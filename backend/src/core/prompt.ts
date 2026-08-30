import { readFileSync } from "node:fs";
import { join } from "node:path";

const PROMPT_PATH = join(__dirname, "../../prompt/")

export function loadPrompt(name: string) {
  return readFileSync(join(PROMPT_PATH, name + ".md")).toString()
}