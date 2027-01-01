import { join } from "node:path";
import { DefaultMessageMiddleware } from "../../src/core/agent/message/middleware";
import { readFileSync, writeFileSync } from "node:fs";
import { saveContextMessage } from "../../src/core/agent/message/message";

const middleware = new DefaultMessageMiddleware()

const resPath = join(__dirname, "../res")
const outPath = join(__dirname, "../out")
const srcPath = join(resPath, "src.json")
const objPath = join(outPath, "obj.json")
const datPath = join(outPath, "dat.json")
const repPath = join(outPath, "rep.json")

const src = JSON.parse(readFileSync(srcPath).toString())

const parsed = middleware.parseProviderMessage(src, "stop")[0]

writeFileSync(objPath, JSON.stringify(parsed.map(a => a.object()), void 0, 2))
writeFileSync(datPath, JSON.stringify(saveContextMessage(parsed), void 0, 2))
writeFileSync(repPath, JSON.stringify(middleware.toProviderMessage(parsed, {
  model: "",
  temperature: 0,
  thinking: { type: "disabled" },
  reasoning_effort: "low"
})[0], void 0, 2))