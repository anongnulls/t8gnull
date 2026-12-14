export class AsyncEntry {
  readonly service: string;
  readonly account: string;
  constructor(service: string, account: string) {
    this.service = service;
    this.account = account;
  }
  async getPassword(): Promise<string | null> {
    throw new Error(
      `Keychain access (${this.service}/${this.account}) is disabled at compile time (T8GNULL_DISABLE_BROWSER_IMPORT=1).`,
    );
  }
}
export class Entry {
  readonly service: string;
  readonly account: string;
  constructor(service: string, account: string) {
    this.service = service;
    this.account = account;
  }
  getPassword(): string | null {
    throw new Error(
      `Keychain access (${this.service}/${this.account}) is disabled at compile time (T8GNULL_DISABLE_BROWSER_IMPORT=1).`,
    );
  }
}
