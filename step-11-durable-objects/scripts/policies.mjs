// Reads one company's policy documents from policies/<folder>/*.md:
// the file name is the document id, the "# " line is the title, and every
// other non-blank line is one rule (one passage), split by the same code the
// Worker's add_policy_document uses.

import { readdir, readFile } from "node:fs/promises";
import { splitDocument } from "../src/passages.ts";

const POLICIES = new URL("../policies/", import.meta.url);

export async function loadPolicies(folder) {
  if (!/^[a-z0-9-]+$/.test(folder ?? "")) throw new Error(`Not a policies folder name: ${folder}`);
  const dir = new URL(`${folder}/`, POLICIES);
  const files = (await readdir(dir)).filter((f) => /^[a-z0-9][a-z0-9-]*\.md$/.test(f)).sort();
  if (files.length === 0) throw new Error(`No .md documents in policies/${folder}/`);
  return Promise.all(
    files.map(async (file) => {
      const text = await readFile(new URL(file, dir), "utf8");
      const title = text.match(/^#\s+(.+)$/m)?.[1]?.trim();
      if (!title) throw new Error(`policies/${folder}/${file} needs a "# Title" line`);
      return { documentId: file.slice(0, -3), title, passages: splitDocument(text) };
    }),
  );
}
