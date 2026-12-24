/**
 * What a session is about: the `tag` entry of its transcript, one per session,
 * as the session list shows it and groups by it.
 */
const SPACES_RE = /\s+/g

/** A topic on one line, single-spaced; empty when there is none. */
export function normalizeTopic(text: string): string {
  return text.replace(SPACES_RE, ' ').trim()
}

/** What two spellings of one topic share: a topic is the same whatever its case. */
export function topicKey(topic: string): string {
  return topic.toLowerCase()
}
