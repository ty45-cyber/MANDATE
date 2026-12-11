// Per-wallet spend serialization.
//
// The Smart Wallet is a single NFT-bearing UTxO: two transactions built
// against the same UTxO cannot both land. Spends for one wallet are queued
// so each intent rebuilds against the latest confirmed wallet UTxO.

export class WalletSpendQueue {
  private tails = new Map<string, Promise<unknown>>();

  enqueue<T>(walletAddress: string, task: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(walletAddress) ?? Promise.resolve();
    // Run after the previous task settles, whether it succeeded or failed.
    const next = previous.then(task, task);
    const tail = next.then(
      () => undefined,
      () => undefined,
    );
    this.tails.set(walletAddress, tail);
    void tail.finally(() => {
      if (this.tails.get(walletAddress) === tail) this.tails.delete(walletAddress);
    });
    return next;
  }
}
