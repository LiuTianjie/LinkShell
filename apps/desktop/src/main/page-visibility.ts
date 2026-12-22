/**
 * Whether anyone can see the workspace page. The window never lets Chromium background it
 * (`backgroundThrottling: false`, `disable-renderer-backgrounding`: heartbeats must not come
 * late), so the page's own Visibility API keeps saying "visible" when the window is hidden or
 * minimised; this is what tells the page to stop drawing. A locked or sleeping computer counts
 * as unseen too, though the window itself is still shown.
 *
 * `emit` runs only when the answer changes, or on `resend` for a page that just loaded.
 */
export class PageVisibility {
  private windowShown = false;
  private locked = false;
  private suspended = false;
  private sent: boolean | undefined;

  constructor(private readonly emit: (visible: boolean) => void) {}

  get visible(): boolean {
    return this.windowShown && !this.locked && !this.suspended;
  }

  setWindowShown(shown: boolean): void {
    this.windowShown = shown;
    this.flush();
  }

  setLocked(locked: boolean): void {
    this.locked = locked;
    this.flush();
  }

  setSuspended(suspended: boolean): void {
    this.suspended = suspended;
    this.flush();
  }

  /**
   * The window took focus: someone is in front of it. Clears a lock or sleep whose end the
   * system never reported, which would otherwise leave the page frozen on screen.
   */
  userReturned(): void {
    this.locked = false;
    this.suspended = false;
    this.flush();
  }

  resend(): void {
    this.sent = this.visible;
    this.emit(this.sent);
  }

  private flush(): void {
    const next = this.visible;
    if (next === this.sent) return;
    this.sent = next;
    this.emit(next);
  }
}
