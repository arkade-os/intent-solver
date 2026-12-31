/** Stops a pass at one call of its own while other passes over the same swap run past it. */
export class HeldCall {
  private arrive!: () => void
  private open!: () => void
  readonly reached = new Promise<void>((resolve) => {
    this.arrive = resolve
  })
  private readonly released = new Promise<void>((resolve) => {
    this.open = resolve
  })

  async wait(): Promise<void> {
    this.arrive()
    await this.released
  }

  release(): void {
    this.open()
  }
}
