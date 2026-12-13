import type { SessionUsage, TranscriptEvent } from '../../../application';
import { latestUsage } from '../shared.ts';

const NOTHING: SessionUsage = { contextUsed: 0, contextWindow: 0, costAmount: null, costCurrency: null };

// The usage the transcript draws: the last the agent truly reported, whatever it reports since. Until both figures of
// the context are known nothing is drawn of it, and a replayed history, which reports no usage, ends with the known one.
export class KnownUsage {
  private latest: SessionUsage = NOTHING;

  // Begins with the usage the chat's record keeps, or with nothing known.
  start(usage: SessionUsage | null): void {
    this.latest = latestUsage(null, usage ?? NOTHING);
  }

  known(): boolean {
    return this.latest.contextUsed > 0 && this.latest.contextWindow > 0;
  }

  // As it is drawn: a context not known has no window, and then no line is drawn.
  usage(): SessionUsage {
    return this.known() ? this.latest : { ...this.latest, contextUsed: 0, contextWindow: 0 };
  }

  // The event as it is drawn, its usage the known one; null for a report of usage that has nothing to draw yet.
  event(event: TranscriptEvent): TranscriptEvent | null {
    if (event.type !== 'usage' && event.type !== 'done') return event;
    this.latest = latestUsage(this.latest, event.usage);
    if (event.type === 'usage' && !this.known()) return null;
    return { ...event, usage: this.usage() };
  }

  history(events: readonly TranscriptEvent[]): TranscriptEvent[] {
    const drawn = events.flatMap((event) => this.event(event) ?? []);
    return this.known() ? [...drawn, { type: 'usage', usage: this.usage(), timestamp: null }] : drawn;
  }
}
