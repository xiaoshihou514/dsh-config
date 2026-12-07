/** 「有变化就推一份」的小工具：宿主流式 Remote 方法用它把状态推给浏览器。 */

export class Changes<T> {
  private readonly waiters = new Set<() => void>();
  private revision = 0;

  constructor(private readonly read: () => T) {}

  /** 状态变了：唤醒所有等着的流。 */
  bump(): void {
    this.revision++;
    for (const wake of [...this.waiters]) wake();
  }

  /**
   * 先推当前值，之后每次 bump 推一份（连续多次 bump 合并成一次）。
   * @param signal - 浏览器断开或取消时结束。
   */
  async *watch(signal: AbortSignal): AsyncIterable<T> {
    let seen = -1;
    while (!signal.aborted) {
      if (seen !== this.revision) {
        seen = this.revision;
        yield this.read();
        continue;
      }
      await new Promise<void>((resolve) => {
        const wake = () => {
          this.waiters.delete(wake);
          signal.removeEventListener("abort", wake);
          resolve();
        };
        this.waiters.add(wake);
        signal.addEventListener("abort", wake, { once: true });
      });
    }
  }
}
