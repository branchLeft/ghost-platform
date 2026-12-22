import {
  type ContentSource,
  type ItemStatus,
  type OpenedItem,
  type QueueItemView,
} from 'ghost-platform-portal-data/tenant';
import { timeElement } from '../shell/dates.js';
import { escapeHtml } from '../shell/html.js';
import { kindFrom } from './moderationSettings.js';

/**
 * The tenant moderation queue: the held items, and one item opened with its
 * content read live from the tenant's own Ghost. The screens read references
 * and the decision from storage and the content from the `ContentSource`
 * port; nothing fetched is written anywhere. A demo slot sees no queue and
 * opens no item, and the kind is read before anything else.
 */

export const QUEUE_PATH = '/moderation/queue';
export const ITEM_PATH = '/moderation/item';

/** What the queue screens need from storage; `TenantDb` satisfies it. */
export interface QueueStore<S> {
  moderationItems(scope: S, status?: ItemStatus): Promise<QueueItemView[]>;
  openModerationItem(scope: S, id: string, source: ContentSource): Promise<OpenedItem | null>;
}

const esc = (value: string): string => escapeHtml(value);

const itemHref = (id: string): string => `${ITEM_PATH}?id=${encodeURIComponent(id)}`;

const DEMO_NOTICE = '<h1>MODERATION_QUEUE_TITLE</h1><p>DEMO_NO_MODERATION_QUEUE</p>';

/** The stored decision for one item: references and scores only. */
function summary(item: QueueItemView): string {
  const classifiers = item.classifiers
    .map(
      (c) =>
        `${esc(c.name)} ${esc(c.confidence.toFixed(2))} ${esc(`CLASSIFIER_${c.state.toUpperCase()}`)}`
    )
    .join(', ');
  return (
    `<dl><dt>CLASSIFIERS</dt><dd>${classifiers}</dd>` +
    `<dt>MEMBER_ID</dt><dd>${esc(item.memberId)}</dd>` +
    `<dt>STATUS</dt><dd>${esc(`STATUS_${item.status.toUpperCase()}`)}</dd>` +
    `<dt>FIRST_SEEN</dt><dd>${timeElement(item.decidedAt)}</dd></dl>`
  );
}

/** The held items for the signed-in tenant; a row opens only when `canOpen`. */
export async function queueBody<S>(
  scope: S,
  kindOf: (scope: S) => Promise<unknown>,
  store: QueueStore<S>,
  canOpen: boolean
): Promise<string> {
  if ((await kindFrom(scope, kindOf)) !== 'REAL') return DEMO_NOTICE;
  const items = await store.moderationItems(scope, 'held');
  const rows =
    items.length === 0
      ? '<p>QUEUE_EMPTY</p>'
      : `<ul>${items
          .map(
            (item) =>
              `<li>${canOpen ? `<a href="${esc(itemHref(item.id))}">OPEN_ITEM</a> ` : ''}${summary(item)}</li>`
          )
          .join('')}</ul>`;
  return `<h1>MODERATION_QUEUE_TITLE</h1>${rows}<p><a href="/moderation">BACK_TO_MODERATION</a></p>`;
}

/**
 * One held item with its content as Ghost holds it now. Ghost no longer
 * holding the subject is the `gone` result; a source that fails is shown as
 * unavailable and never as gone. An id that is not one of the tenant's own
 * items reads as not found, and the source is not asked about it.
 */
export async function itemBody<S>(
  scope: S,
  kindOf: (scope: S) => Promise<unknown>,
  store: QueueStore<S>,
  source: ContentSource,
  id: string
): Promise<string> {
  if ((await kindFrom(scope, kindOf)) !== 'REAL') return DEMO_NOTICE;
  const back = '<p><a href="/moderation/queue">BACK_TO_QUEUE</a></p>';
  let opened: OpenedItem | null;
  try {
    opened = await store.openModerationItem(scope, id, source);
  } catch {
    return `<h1>MODERATION_ITEM_TITLE</h1><p>ITEM_CONTENT_UNAVAILABLE</p>${back}`;
  }
  if (opened === null) {
    return `<h1>MODERATION_ITEM_TITLE</h1><p>ITEM_NOT_FOUND</p>${back}`;
  }
  const content =
    opened.content.state === 'gone'
      ? '<p>ITEM_GONE_FROM_GHOST</p>'
      : `<h2>ITEM_COMMENT_TEXT</h2><blockquote>${esc(opened.content.text)}</blockquote>` +
        `<p>MEMBER_DISPLAY_NAME ${esc(opened.content.memberDisplayName)}</p>` +
        `<p>POST_TITLE ${esc(opened.content.postTitle)}</p>`;
  return `<h1>MODERATION_ITEM_TITLE</h1>${content}${summary(opened.item)}${back}`;
}
