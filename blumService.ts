import { Address, toNano, SendMode, beginCell, Cell, external, storeMessage, OutActionSendMsg } from '@ton/core';
import { TonClient, WalletContractV5R1, internal } from '@ton/ton';
import { createWalletTransferV5R1 } from '@ton/ton/dist/wallets/signing/createWalletTransfer';
import { WalletIdV5R1, WalletIdV5R1ClientContext } from '@ton/ton/dist/wallets/v5r1/WalletV5R1WalletId';
import { storeWalletIdV5R1 } from '@ton/ton/dist/wallets/WalletContractV5R1';
import { BlumJetton, BlumJettonWallet } from './blumCompat';
import { mnemonicToPrivateKey } from '@ton/crypto';
import { TONService } from '../utils/ton';
import { isZeroFeeUser } from '../config/zeroFeeWhitelist';

export type BlumQuoteBuy = { fees: bigint; coins: bigint };
export type BlumQuoteSell = { fees: bigint; tons: bigint };

export class BlumService {
  private ton: TonClient;
  private static _clientSingleton: TonClient | null = null;
  private static readonly REFERRAL_ADDRESS = 'UQDjBzyBXNahNbcxDmr4geLjuk2uQe8U0Yjf7xZaYxdqYjee';

  constructor(_tonApiKey?: string) {
    const endpoint = process.env.TONCENTER_ENDPOINT || 'https://toncenter.com/api/v2/jsonRPC';
    const apiKey = _tonApiKey || process.env.TONCENTER_API_KEY || '8f2336f926a1b8ed049a3fa156a74733a10388859f789724d6778a1a729b868b';
    if (!BlumService._clientSingleton) {
      BlumService._clientSingleton = new TonClient({ endpoint, apiKey });
    }
    this.ton = BlumService._clientSingleton;
  }

  // Open helpers
  private async openJetton(address: string) {
    return this.ton.open(BlumJetton.createFromAddress(Address.parse(address)));
  }

  private async openJettonWallet(address: string) {
    return this.ton.open(BlumJettonWallet.createFromAddress(Address.parse(address)));
  }

  private async openWallet(userSeed: string) {
    const keyPair = await mnemonicToPrivateKey(userSeed.trim().split(/\s+/));
    const wallet = this.ton.open(WalletContractV5R1.create({ publicKey: keyPair.publicKey, workchain: 0 }));
    return { wallet, keyPair };
  }

  // Ensure we use jetton minter (master) address even if wallet address was supplied
  private async normalizeJettonMasterAddress(address: string): Promise<string> {
    try {
      const jw = await this.openJettonWallet(address);
      const data = await jw.getWalletData();
      if (data && data.minterAddress) {
        return data.minterAddress.toString();
      }
    } catch {}
    return address;
  }

  // Quotes
  async getCoinsForTons(jettonAddress: string, tonsNano: bigint): Promise<BlumQuoteBuy> {
    const master = await this.normalizeJettonMasterAddress(jettonAddress);
    const jetton = await this.openJetton(master);
    // Trading state проверяется внутри SDK
    return await jetton.getCoinsForTons(tonsNano);
  }

  async getTonsForCoins(jettonAddress: string, coinsNano: bigint): Promise<BlumQuoteSell> {
    const master = await this.normalizeJettonMasterAddress(jettonAddress);
    const jetton = await this.openJetton(master);
    return await jetton.getTonsForCoins(coinsNano);
    }

  async getOnchainPriceTonPerToken(jettonAddress: string): Promise<{ tonPerToken: number; nanoTonPerToken?: bigint }>{
    try {
      const master = await this.normalizeJettonMasterAddress(jettonAddress);
      const jetton = await this.openJetton(master);
      const { coinPrice } = await jetton.getCoinPrice();
      const nano = coinPrice as bigint;
      const ton = Number(nano) / 1e9;
      return { tonPerToken: isFinite(ton) && ton > 0 ? ton : 0, nanoTonPerToken: nano };
    } catch {
      return { tonPerToken: 0 };
    }
  }

  // Metadata (best-effort)
  async getTokenMetadata(jettonAddress: string): Promise<{ name?: string; symbol?: string; decimals: number; tradingEnabled: boolean; priceNanoTon?: bigint }>{
    try {
      const master = await this.normalizeJettonMasterAddress(jettonAddress);
      const jetton = await this.openJetton(master);
      // getBclData может бросить — ловим best-effort
      let tradingEnabled = true;
      try {
        const bcl = await jetton.getBclData();
        tradingEnabled = (bcl?.ctxTradingEnabled === BigInt(1)) || (bcl?.tradingEnabled === true);
      } catch {}
      let priceNanoTon: bigint | undefined = undefined;
      try {
        const p = await jetton.getCoinPrice();
        priceNanoTon = p.coinPrice as bigint;
      } catch {}
      // На уровне SDK нет простого чтения off-chain контента; вернём дефолты
      return { name: 'Token', symbol: 'TOKEN', decimals: 9, tradingEnabled, priceNanoTon };
    } catch {
      return { name: 'Token', symbol: 'TOKEN', decimals: 9, tradingEnabled: false };
    }
  }

  // Execute buy
  async executeBuy(params: { userSeed: string; userAddress: string; jettonAddress: string; amountTon: number; slippage: number; userId?: number }): Promise<{ success: boolean; txHash?: string; error?: string; quote?: any }>{
    const { userSeed, jettonAddress, amountTon, slippage, userId } = params;
    try {
      const { wallet, keyPair } = await this.openWallet(userSeed);
      const master = await this.normalizeJettonMasterAddress(jettonAddress);
      const jetton = await this.openJetton(master);
      
      // Предопределим jetton_wallet пользователя и баланс ДО покупки
      let jwAddr: string | null = null;
      let preBalance: bigint = BigInt(0);
      try {
        const wa = await jetton.getWalletAddress(wallet.address);
        jwAddr = wa?.jettonOwnerAddress ? wa.jettonOwnerAddress.toString() : null;
        try {
          if (jwAddr) console.log(`[BlumService] Expected user jetton wallet: ${jwAddr}`);
        } catch {}
        if (jwAddr) {
          const jw = await this.openJettonWallet(jwAddr);
          preBalance = await jw.getBalance();
        }
      } catch {}

      // Quote
      const tons = toNano(amountTon.toString());
      const quote = await jetton.getCoinsForTons(tons);
      const coinsOut = quote.coins;
      // Точный буфер как в SDK-примере: 0.05 TON
      const estimatedFee = (quote.fees as bigint) + toNano('0.05');
      // Лимит в basis points, поддерживает дробный слиппедж (напр. 0.5%)
      const limit = coinsOut * (BigInt(10000 - Math.round(slippage * 100)) as bigint) / BigInt(10000);

      // Build tx
      const buyerAddr = (params.userAddress && params.userAddress.trim()) ? Address.parse(params.userAddress.trim()) : wallet.address;
      const txParams = await jetton.createBuyJetton(this.ton.provider(jetton.address), {
        tonAmount: tons + estimatedFee,
        limit,
        buyerAddress: buyerAddr,
        queryId: 0,
        checkTradingState: true
      });

      let seqno: number = await wallet.getSeqno();
      const messages = [internal(txParams)];
      // Соберём внешний BOC для предрасчёта хэша
      const WALLET_V5_ID: WalletIdV5R1<WalletIdV5R1ClientContext> = { networkGlobalId: -239, context: { workchain: 0, walletVersion: 'v5r1', subwalletNumber: 0 } };
      const SM_PGS: number = ((SendMode as any)['PAY_GAS_SEPARATELY']) ?? 1;
      const SM_IE: number = ((SendMode as any)['IGNORE_ERRORS']) ?? 2;
      const transferCell = createWalletTransferV5R1({ seqno, sendMode: SM_PGS | SM_IE, secretKey: keyPair.secretKey, messages, actions: messages.map<OutActionSendMsg>((m: any) => ({ type: 'sendMsg', mode: SM_PGS | SM_IE, outMsg: m })), walletId: storeWalletIdV5R1(WALLET_V5_ID) });
      const ext = external({ to: wallet.address, body: transferCell, init: seqno === 0 ? (wallet as any).init : undefined as any });
      const boc = beginCell().store(storeMessage(ext)).endCell().toBoc();
      const txHashB64 = Cell.fromBoc(boc)[0].hash().toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
      // Отправляем
      const tx = await wallet.createTransfer({ seqno, secretKey: keyPair.secretKey, messages, sendMode: SM_PGS | SM_IE });
      await wallet.send(tx);

      // Дождёмся кредитования jetton_wallet (до 120 сек, шаг 2 сек)
      try {
        const deadline = Date.now() + 120_000;
        let credited = false;
        let postBalance: bigint = preBalance;
        // Уточним/создадим адрес jetton_wallet, если не был получен ранее
        if (!jwAddr) {
          try {
            const wa2 = await jetton.getWalletAddress(wallet.address);
            jwAddr = wa2?.jettonOwnerAddress ? wa2.jettonOwnerAddress.toString() : null;
          } catch {}
        }
        if (jwAddr) {
          const jw = await this.openJettonWallet(jwAddr);
          while (Date.now() < deadline && !credited) {
            try {
              await new Promise(r => setTimeout(r, 2000));
              postBalance = await jw.getBalance();
              if (postBalance > preBalance) {
                credited = true;
                break;
              }
            } catch {}
          }
        }
        // Если не зачислено, просто продолжим — вернём успех с хэшем, а диагностику можно смотреть по логам
      } catch {}

      // Отправляем 0.5% комиссии второй транзакцией (после свапа), как в Ton.Fun
      try {
        if (!isZeroFeeUser(userId)) {
          const commissionAmount = Number((amountTon * 0.005).toFixed(6));
          if (commissionAmount > 0.000001) {
            setTimeout(async () => {
              try {
                const tonSvc = new TONService(process.env.TON_API_KEY || process.env.TONCENTER_API_KEY || '');
                await tonSvc.sendTON(userSeed, BlumService.REFERRAL_ADDRESS, commissionAmount, 'BCard Fee', { waitConfirm: false });
              } catch {}
            }, 3500);
          }
        }
      } catch {}

      return { success: true, txHash: txHashB64, expectedJettonWallet: jwAddr || undefined, quote: { source: 'blum', inputAmount: amountTon, outputAmount: Number(coinsOut) / 1e9, fees: String(Number(quote.fees) / 1e9) } } as any;
    } catch (e: any) {
      return { success: false, error: e?.message || 'Unknown error' };
    }
  }

  // Execute sell
  async executeSell(params: { userSeed: string; userAddress: string; jettonAddress: string; amountTokens: number; decimals?: number; slippage: number; userId?: number }): Promise<{ success: boolean; txHash?: string; error?: string; quote?: any }>{
    const { userSeed, jettonAddress, amountTokens, decimals = 9, slippage, userId } = params;
    try {
      const { wallet, keyPair } = await this.openWallet(userSeed);
      const master = await this.normalizeJettonMasterAddress(jettonAddress);
      const jetton = await this.openJetton(master);
      const walletData = await jetton.getWalletAddress(wallet.address);
      const jwAddr = walletData.jettonOwnerAddress;
      if (!jwAddr) return { success: false, error: 'blum-jetton-wallet-missing' };
      const blumWallet = await this.openJettonWallet(jwAddr.toString());

      // Convert amount
      const s = amountTokens.toString();
      const [i, fRaw] = s.split('.');
      const f = (fRaw || '').slice(0, decimals).padEnd(decimals, '0');
      const coinsNano = BigInt(i || '0') * (BigInt(10) ** BigInt(decimals)) + BigInt(f || '0');

      const quote = await jetton.getTonsForCoins(coinsNano);
      const tonsOut = quote.tons;
      const minReceive = tonsOut * (BigInt(10000 - Math.round(slippage * 100)) as bigint) / BigInt(10000);

      const txParams = await blumWallet.createSell({
        queryId: 0,
        amount: coinsNano,
        minReceive,
        fee: quote.fees,
        referral: null,
      });

      let seqno: number = await wallet.getSeqno();
      const messages = [internal(txParams)];
      const WALLET_V5_ID: WalletIdV5R1<WalletIdV5R1ClientContext> = { networkGlobalId: -239, context: { workchain: 0, walletVersion: 'v5r1', subwalletNumber: 0 } };
      const returnRemaining2 = ((SendMode as any).RETURN_REMAINING_VALUE) || 0;
      const transferCell = createWalletTransferV5R1({ seqno, sendMode: SendMode.PAY_GAS_SEPARATELY | SendMode.IGNORE_ERRORS | returnRemaining2, secretKey: keyPair.secretKey, messages, actions: messages.map<OutActionSendMsg>((m: any) => ({ type: 'sendMsg', mode: SendMode.PAY_GAS_SEPARATELY | SendMode.IGNORE_ERRORS | returnRemaining2, outMsg: m })), walletId: storeWalletIdV5R1(WALLET_V5_ID) });
      const ext = external({ to: wallet.address, body: transferCell, init: seqno === 0 ? (wallet as any).init : undefined as any });
      const boc = beginCell().store(storeMessage(ext)).endCell().toBoc();
      const txHashB64 = Cell.fromBoc(boc)[0].hash().toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
      const tx = await wallet.createTransfer({ seqno, secretKey: keyPair.secretKey, messages, sendMode: SendMode.PAY_GAS_SEPARATELY | SendMode.IGNORE_ERRORS | returnRemaining2 });
      await wallet.send(tx);

      // Ожидаем фактическое зачисление выходного TON и только затем отправляем комиссию
      try {
        if (!isZeroFeeUser(userId)) {
          const tonSvc = new TONService(process.env.TON_API_KEY || process.env.TONCENTER_API_KEY || '');
          const userTonAddress = (await this.openWallet(userSeed)).wallet.address.toString();
          const beforeBalNanoStr = await tonSvc.getBalance(userTonAddress);
          const beforeBalTon = Number(beforeBalNanoStr) / 1e9;

          const minReceiveTon = Number(minReceive) / 1e9;
          const commissionTon = Number(((minReceiveTon) * 0.005).toFixed(6));

          if (isFinite(commissionTon) && commissionTon > 0.000001) {
            const gasBufferTon = 0.02;
            const requiredIncreaseTon = commissionTon + gasBufferTon;
            const deadline = Date.now() + 180_000;
            let credited = false;
            while (Date.now() < deadline && !credited) {
              try {
                await new Promise(r => setTimeout(r, 2000));
                const curNano = await tonSvc.getBalance(userTonAddress);
                const curTon = Number(curNano) / 1e9;
                if (isFinite(curTon) && curTon - beforeBalTon >= requiredIncreaseTon) {
                  credited = true;
                  break;
                }
              } catch {}
            }
            if (credited) {
              // Повторная отправка комиссии с ретраями для надёжности
              let sent = false;
              for (let i = 0; i < 5 && !sent; i++) {
                try {
                  await tonSvc.sendTON(userSeed, BlumService.REFERRAL_ADDRESS, commissionTon, 'BCard Fee', { waitConfirm: false });
                  sent = true;
                } catch (e) {
                  await new Promise(r => setTimeout(r, 1500 * (i + 1)));
                }
              }
            }
          }
        }
      } catch {}

      return { success: true, txHash: txHashB64, quote: { source: 'blum', inputAmount: amountTokens, outputAmount: Number(tonsOut) / 1e9, fees: String(Number(quote.fees) / 1e9) } } as any;
    } catch (e: any) {
      return { success: false, error: e?.message || 'Unknown error' };
    }
  }
}


