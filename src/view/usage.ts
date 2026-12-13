import type { SessionUsage, TranscriptEvent } from '../../../application';

// What the agent last truly reported of its context and cost. An agent may report a context of zero for a turn that was
// cancelled, that failed or whose provider counted no tokens, and no cost while a turn runs; its replayed history
// reports neither. So each figure is kept until a newer real one takes its place, higher or lower, and until both
// figures of the context are known nothing is drawn of it.
export class KnownUsage {
  private used = 0;
  private size = 0;
  private cost: number | null = null;
  private currency: string | null = null;

  forget(): void {
    this.used = 0;
    this.size = 0;
    this.cost = null;
    this.currency = null;
  }

  // The event as it is drawn, its usage the known one; null for a report of usage that has nothing to draw yet.
  event(event: TranscriptEvent): TranscriptEvent | null {
    if (event.type !== 'usage' && event.type !== 'done') return event;
    const { contextUsed, contextWindow, costAmount, costCurrency } = event.usage;
    if (contextUsed > 0) this.used = contextUsed;
    if (contextWindow > 0) this.size = contextWindow;
    if (costAmount !== null) {
      this.cost = costAmount;
      this.currency = costCurrency;
    }
    if (event.type === 'usage' && !this.known()) return null;
    return { ...event, usage: this.usage() };
  }

  // A replayed history, ending with the known usage, as a replay draws the transcript from nothing.
  history(events: readonly TranscriptEvent[]): TranscriptEvent[] {
    const drawn = events.flatMap((event) => this.event(event) ?? []);
    return this.known() ? [...drawn, { type: 'usage', usage: this.usage(), timestamp: null }] : drawn;
  }

  private known(): boolean {
    return this.used > 0 && this.size > 0;
  }

  private usage(): SessionUsage {
    const known = this.known();
    return { contextUsed: known ? this.used : 0, contextWindow: known ? this.size : 0, costAmount: this.cost, costCurrency: this.currency };
  }
}
