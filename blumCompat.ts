import { Address, Cell, TupleBuilder, beginCell, toNano } from '@ton/core';

// Minimal local-compatible wrappers of @fiscaldev/blum-sdk to avoid ESM import issues.

export class BlumJetton {
  static BUY: number = 0xaf750d34;
  static SELL: number = 0x742b36d8;
  address: Address;

  constructor(address: Address) {
    this.address = address;
  }

  static createFromAddress(address: Address): BlumJetton {
    return new BlumJetton(address);
  }

  async getJettonData(provider: any): Promise<{ ctxTotalSupply: bigint; mintable: bigint; ctxAdmin: Address | null; ctxContent: any; ctxWalletCode: any }>{
    const source = (await provider.get('get_jetton_data')).stack;
    const ctxTotalSupply = source.pop().value as bigint;
    const mintable = source.pop().value as bigint;
    const ctxAdminCell = source.pop().cell as Cell;
    const ctxAdmin = ctxAdminCell.asSlice().loadAddressAny() as Address | null;
    const ctxContent = source.pop();
    const ctxWalletCode = source.pop();
    return { ctxTotalSupply, mintable, ctxAdmin, ctxContent, ctxWalletCode } as any;
  }

  async getWalletAddress(provider: any, ownerAddress: Address): Promise<{ jettonOwnerAddress: Address | null }>{
    const builder = new TupleBuilder();
    builder.writeAddress(ownerAddress);
    const source = (await provider.get('get_wallet_address', builder.build())).stack;
    const ownerAddressCell = source.pop().cell as Cell;
    const jettonOwnerAddress = ownerAddressCell.asSlice().loadAddressAny() as Address | null;
    return { jettonOwnerAddress };
  }

  async getCoinPrice(provider: any): Promise<{ coinPrice: bigint }>{
    const source = (await provider.get('coin_price')).stack;
    const coinPrice = source.pop().value as bigint;
    return { coinPrice };
  }

  async getCoinsForTons(provider: any, tons: bigint, checkTradingState: boolean = true): Promise<{ fees: bigint; coins: bigint }>{
    const tradingState = await this.getTradingState(provider);
    if (!tradingState.tradingEnabled && checkTradingState) {
      throw new Error('Trading is disabled');
    }
    const builder = new TupleBuilder();
    builder.writeNumber(tons);
    const source = (await provider.get('coins_for_tons', builder.build())).stack;
    const fees = source.pop().value as bigint;
    const coins = source.pop().value as bigint;
    return { fees, coins };
  }

  async getTonsForCoins(provider: any, coins: bigint, checkTradingState: boolean = true): Promise<{ fees: bigint; tons: bigint }>{
    const tradingState = await this.getTradingState(provider);
    if (!tradingState.tradingEnabled && checkTradingState) {
      throw new Error('Trading is disabled');
    }
    const builder = new TupleBuilder();
    builder.writeNumber(coins);
    const source = (await provider.get('tons_for_coins', builder.build())).stack;
    const fees = source.pop().value as bigint;
    const tons = source.pop().value as bigint;
    return { fees, tons };
  }

  async getBclData(provider: any): Promise<any> {
    const source = (await provider.get('get_bcl_data')).stack;
    return {
      ctxTotalSupply: source.readBigNumber(),
      ctxBclSupply: source.readBigNumber(),
      ctxLiqSupply: source.readBigNumber(),
      ctxAdmin: source.readAddressOpt(),
      ctxAuthorAddress: source.readAddressOpt(),
      ctxContent: source.readCellOpt(),
      ctxFeeAddress: source.readAddressOpt(),
      ctxTradeFeeNumerator: source.readBigNumber(),
      ctxTradeFeeDenominator: source.readBigNumber(),
      ctxTtl: source.readBigNumber(),
      ctxLastTradeDate: source.readBigNumber(),
      ctxTradingEnabled: source.readBigNumber(),
      ctxTonLiqCollected: source.readBigNumber(),
      ctxReferral: source.readCellOpt(),
      ctxTradingCloseFee: source.readBigNumber(),
      fullPriceTonNeed: source.readBigNumber(),
      fullPriceTonFees: source.readBigNumber(),
      ctxRouterAddress: source.readAddressOpt(),
      ctxRouterPtonWalletAddress: source.readAddressOpt(),
    };
  }

  async getTradingState(provider: any): Promise<{ tradingEnabled: boolean }>{
    const bclData = await this.getBclData(provider);
    const tradingEnabled = bclData.ctxTradingEnabled === BigInt(1);
    return { tradingEnabled };
  }

  async createBuyJetton(options: { tonAmount: bigint; limit: bigint; queryId?: number; referral?: Cell | null; buyerAddress?: Address | null; checkTradingState?: boolean }): Promise<{ to: Address; value: bigint; body: Cell }>;
  async createBuyJetton(provider: any, options: { tonAmount: bigint; limit: bigint; queryId?: number; referral?: Cell | null; buyerAddress?: Address | null; checkTradingState?: boolean }): Promise<{ to: Address; value: bigint; body: Cell }>;
  async createBuyJetton(a: any, b?: any): Promise<{ to: Address; value: bigint; body: Cell }>{
    const hasProvider = b !== undefined;
    const provider = hasProvider ? a : null;
    const options = hasProvider ? b : a;
    const { tonAmount, limit, queryId = 0, referral = null, buyerAddress = null, checkTradingState = true } = options as { tonAmount: bigint; limit: bigint; queryId?: number; referral?: Cell | null; buyerAddress?: Address | null; checkTradingState?: boolean };
    if (tonAmount < toNano('0.05')) {
      throw new Error('Minimum amount must be > 0.05 TON');
    }
    if (checkTradingState && provider) {
      const tradingState = await this.getTradingState(provider);
      if (!tradingState.tradingEnabled) throw new Error('Trading is disabled');
    }
    let body = beginCell()
      .storeUint(BlumJetton.BUY, 32)
      .storeUint(queryId, 64)
      .storeCoins(limit)
      .storeMaybeRef(referral);
    if (buyerAddress) {
      body.storeAddress(buyerAddress);
    }
    // Всегда отправляем Buy на адрес минтера (master), как в оригинальном SDK
    return { to: this.address, value: tonAmount, body: body.endCell() };
  }
}

export class BlumJettonWallet {
  static TRANSFER: number = 0x0f8a7ea5;
  static TRANSFER_NOTIFICATION: number = 0x7362d09c;
  static INTERNAL_TRANSFER: number = 0x178d4519;
  static BURN: number = 0x595f07bc;
  static EXCESSES: number = 0xd53276db;
  static SELL: number = 0x742b36d8;
  address: Address;

  constructor(address: Address) {
    this.address = address;
  }

  static createFromAddress(address: Address): BlumJettonWallet {
    return new BlumJettonWallet(address);
  }

  async createTransfer(value: bigint, options: { queryId?: number; amount: bigint; destination: Address; responseAddress: Address; customPayload?: Cell | null; forwardAmount?: bigint; forwardPayload?: Cell | null }): Promise<{ to: Address; value: bigint; body: Cell }>{
    const { queryId, amount, destination, responseAddress, customPayload, forwardAmount, forwardPayload } = options;
    return {
      to: this.address,
      value: value,
      body: beginCell()
        .storeUint(BlumJettonWallet.TRANSFER, 32)
        .storeUint(queryId ?? 0, 64)
        .storeCoins(amount)
        .storeAddress(destination)
        .storeAddress(responseAddress)
        .storeMaybeRef(customPayload ?? null)
        .storeCoins(forwardAmount ?? BigInt(0))
        .storeMaybeRef(forwardPayload ?? null)
        .endCell(),
    };
  }

  async createSell(options: { queryId?: number; amount: bigint; minReceive: bigint; fee: bigint; referral?: Cell | null; value?: bigint }): Promise<{ to: Address; value: bigint; body: Cell }>{
    const { queryId, amount, minReceive, fee, referral = null, value = toNano('0.06') } = options;
    return {
      to: this.address,
      value: value + fee,
      body: beginCell()
        .storeUint(BlumJettonWallet.SELL, 32)
        .storeUint(queryId ?? 0, 64)
        .storeCoins(amount)
        .storeCoins(minReceive)
        .storeMaybeRef(referral)
        .endCell(),
    };
  }

  async getWalletData(provider: any): Promise<{ balance: bigint; ownerAddress: Address; minterAddress: Address; walletCode: Cell }>{
    const result = await provider.get('get_wallet_data', []);
    const balance = result.stack.readBigNumber();
    const ownerAddress = result.stack.readAddress();
    const minterAddress = result.stack.readAddress();
    const walletCode = result.stack.readCell();
    return { balance, ownerAddress, minterAddress, walletCode };
  }

  async getBalance(provider: any): Promise<bigint> {
    const { balance } = await this.getWalletData(provider);
    return balance;
  }
}


