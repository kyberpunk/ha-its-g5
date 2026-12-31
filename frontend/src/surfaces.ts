interface Surface {
  kind: string;
  token: string;
  dismiss: () => void;
}

/** Give Back the same dismissal order as Escape without changing panel routes. */
export class SurfaceHistory {
  private sequence = 0;
  private readonly stack: Surface[] = [];
  private readonly scope = Math.random().toString(36).slice(2);

  get top(): string | undefined { return this.stack.at(-1)?.kind; }

  open(kind: string, dismiss: () => void, url = location.href): void {
    const token = `${this.scope}-${++this.sequence}`;
    history.pushState({ ...history.state, itsG5Surface: token }, '', url);
    this.stack.push({ kind, token, dismiss });
  }

  navigate(): void {
    const token = history.state?.itsG5Surface;
    const retained = this.stack.findIndex(surface => surface.token === token) + 1;
    this.dismissFrom(retained);
  }

  close(kind: string): void {
    const index = this.stack.findIndex(surface => surface.kind === kind);
    if (index >= 0) this.release(index);
  }

  closeAll(): void { this.release(0); }

  private release(index: number): void {
    const count = this.stack.length - index;
    if (!count) return;
    const ownsHistory = history.state?.itsG5Surface === this.stack.at(-1)?.token;
    this.dismissFrom(index);
    if (ownsHistory) history.go(-count);
  }

  private dismissFrom(index: number): void {
    for (const surface of this.stack.splice(index).reverse()) surface.dismiss();
  }
}
