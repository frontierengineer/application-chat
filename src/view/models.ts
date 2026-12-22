import type { AvailableModel, Result, SurfaceContext } from '../../../application';
import { ds, h } from './dom.ts';

export type ModelGroups = readonly Pick<AvailableModel, 'label' | 'versions'>[];

// The models without who starred them, for telling whether a picker has to be drawn again: a star changes in place, so
// an open picker is never replaced under the person.
export const withoutStars = (groups: ModelGroups): unknown => groups.map((group) => [group.label, group.versions.map(({ favorite: _, ...version }) => version)]);

export function showStars(select: HTMLSelectElement, groups: ModelGroups): void {
  const favorites = new Set(groups.flatMap((group) => group.versions).filter((version) => version.favorite === true).map((version) => version.id));
  for (const option of select.options) if (option.dataset.starred !== undefined) option.dataset.starred = String(favorites.has(option.value));
}

export interface ModelPicker {
  context: Pick<SurfaceContext, 'runtimes'>;
  runtimeId: string;
  groups: ModelGroups;
  chosen: string;
  // What leaves the choice to the agent is called.
  unchosen: string;
  attributes: Record<string, string>;
  notStarred(answer: Exclude<Result, { ok: true }>): void;
}

// The models a runtime offers, by any words of a model's name, version or group. Before anything is typed the Design
// System lists the starred ones and the one chosen, or every one while none is starred. An older Frontier keeps no
// stars, and every model is listed there.
export function modelPicker(picker: ModelPicker): { select: HTMLSelectElement; element: HTMLElement } {
  const stars = picker.context.runtimes.setFavorite !== undefined;
  const select = h('select', {},
    h('option', { value: '', selected: picker.chosen === '' }, picker.unchosen),
    ...picker.groups.map((group) => h('optgroup', { label: group.label },
      ...group.versions.map((version) => h('option', { value: version.id, selected: version.id === picker.chosen, ...(stars ? { 'data-starred': String(version.favorite === true) } : {}) }, version.label)))));
  const element = ds('frontier-combobox', picker.attributes, select);
  element.addEventListener('frontier-star', async (event) => {
    const { value, starred } = (event as CustomEvent<{ value: string; starred: boolean }>).detail;
    const answer = await picker.context.runtimes.setFavorite?.(picker.runtimeId, value, starred);
    if (!answer) return;
    if (!answer.ok) picker.notStarred(answer);
    else for (const option of select.options) if (option.value === value) option.dataset.starred = String(starred);
  });
  return { select, element };
}
