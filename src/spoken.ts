import type { PromptContentPart, TranscriptEvent } from '../../application';
import { type ChatPrompt, promptText, startsAfresh } from './shared.ts';

// What an agent is told of a turn spoken in real time. The Application Interface gives a prompt no system or developer
// message and a part no audience, so it follows the person's words in the tag agents know as an instruction from their
// harness and not from the person, and Chat leaves it out wherever it draws a prompt. It is in the same text part as
// those words, since an agent reports each part of a prompt as a turn of its own.
const OPENS = 'Real-time voice turn:';

// With every spoken turn. A typed turn carries nothing, so leaving real time needs no message.
export const MARKER = `${OPENS} the person said this aloud, and your reply is read aloud as you write it. Follow the real-time rules.`;

// With the first spoken turn of a conversation only, after the marker.
export const RULES = `Real-time rules, for this turn and every later one marked as a real-time voice turn:
1. Reply at once. Before any thinking or tool use, write one short sentence saying what you understood or are about to do. Then think and use tools. Then give the answer.
2. Write only letters and normal punctuation. Spell out every number, date, time, unit, symbol, path and piece of code as a person would read it aloud.
3. No markdown, lists, tables, code or links. Keep sentences short.
4. Put long or visual content in a file, or offer it. Never read it out.
Answer turns without the mark as usual.`;

const BLOCK = new RegExp(`\\n{0,2}<system-reminder>\\n${OPENS}[\\s\\S]*?</system-reminder>`, 'g');

// The prompt as a spoken turn sends it, with the rules too when the agent does not hold them.
export function spokenPrompt(prompt: ChatPrompt, rules: boolean): ChatPrompt {
  const said: readonly PromptContentPart[] = typeof prompt === 'string' ? [{ type: 'text', text: prompt }] : prompt;
  const block = `<system-reminder>\n${rules ? `${MARKER}\n\n${RULES}` : MARKER}\n</system-reminder>`;
  const words = said.findIndex((part) => part.type === 'text');
  if (words === -1) return [...said, { type: 'text', text: block }];
  return said.map((part, index) => (index === words && part.type === 'text' ? { ...part, text: `${part.text}\n\n${block}` } : part));
}

// A transcript's event with only the person's own words in its prompt; null for a prompt that was the block alone, as
// an agent replays each part by itself of the prompts Chat once sent with the block as a part of its own.
export function withoutSpoken(event: TranscriptEvent): TranscriptEvent | null {
  if (event.type !== 'turn_start') return event;
  const userPrompt = event.userPrompt.replace(BLOCK, '');
  if (userPrompt === event.userPrompt) return event;
  return userPrompt === '' ? null : { ...event, userPrompt };
}

// Whether a prompt is an agent's command to compact its conversation or start it afresh, which loses the rules.
export function losesRules(prompt: ChatPrompt): boolean {
  return startsAfresh(prompt) || /^\/compact(\s|$)/.test(promptText(prompt).trim());
}
