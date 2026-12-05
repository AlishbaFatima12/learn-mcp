/**
 * Splitting a policy document into passages: one rule per passage, each with
 * its line number, so a citation points at exactly one rule (book lesson 19.13).
 *
 * A document is plain text with one rule per line, usually numbered
 * ("1. ...", "2. ..."). Blank lines are skipped. Line N is the Nth rule, so
 * "discounts, line 3" means rule 3 of the discounts policy.
 *
 * Imports nothing, so the Worker (add_policy_document) and the Node embed
 * and eval scripts split documents the same way.
 */

export interface Passage {
  line: number;
  content: string;
}

/** Limits that keep one call to add_policy_document small and quick to embed. */
export const LIMITS = { textChars: 12_000, rules: 40, ruleChars: 1_000 } as const;

export class PolicyInputError extends Error {}

export function splitDocument(text: string): Passage[] {
  if (text.length > LIMITS.textChars) {
    throw new PolicyInputError(
      `The document is too large: ${text.length} characters, and the limit is ${LIMITS.textChars}. Split it into smaller documents (for example one per topic).`,
    );
  }
  const rules = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("#"));
  if (rules.length === 0) throw new PolicyInputError("The document has no rules. Put one rule per line, like '1. Discounts above 10% need a manager.'");
  if (rules.length > LIMITS.rules) {
    throw new PolicyInputError(`The document has ${rules.length} rules, and the limit is ${LIMITS.rules}. Split it into smaller documents.`);
  }
  return rules.map((content, i) => {
    if (content.length > LIMITS.ruleChars) {
      throw new PolicyInputError(`Rule ${i + 1} is ${content.length} characters long; keep each rule under ${LIMITS.ruleChars}.`);
    }
    return { line: i + 1, content };
  });
}

/**
 * What gets embedded for a passage: the document's title, then the rule.
 * The title gives a short rule its topic ("Returns: 3. Opened items ...").
 */
export function passageText(title: string, content: string): string {
  return `${title}: ${content}`;
}
