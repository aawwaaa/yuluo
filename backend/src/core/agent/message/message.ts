import { ContentObject, ContentObjectConcrate, ContextMessageObject } from "protocol";

// ============ 字段表类型 ============
type FieldMap = Record<string, string>;   // 输出键 → 实例属性名

const messageTypes: Record<string, new () => ContextMessage> = {};

export class ContextMessage {
  // 每层只声明「本层追加」的部分
  static tags: string[] = ["message"];
  static objectFields: FieldMap = {};
  static saveFields: FieldMap = {};
  static loadFields: FieldMap = {};

  meta: any = {};
  content: ContentObject = contentObject()

  providerMeta: {
    order: string[]
    extra: Record<string, any>
  } | null = null

  rolename: string | undefined = void 0

  // -------- 统一实现：沿继承链合并 --------
  private static _collect(cls: any, prop: "objectFields" | "saveFields" | "loadFields"): FieldMap {
    const chain: any[] = [];
    for (let c = cls; c && c !== Function.prototype; c = Object.getPrototypeOf(c)) {
      chain.unshift(c);
    }
    const out: FieldMap = {};
    for (const c of chain) {
      if (c[prop]) Object.assign(out, c[prop]);
    }
    return out;
  }

  private _extra(prop: "objectFields" | "saveFields"): Record<string, any> {
    const cls = this.constructor as any;
    const out: Record<string, any> = {};
    for (const [outKey, srcProp] of Object.entries(ContextMessage._collect(cls, prop))) {
      out[outKey] = (this as any)[srcProp];
    }
    return out;
  }

  typeChain(): string[] {
    const chain: string[] = [];
    for (let c: any = this.constructor; c && c !== Function.prototype; c = Object.getPrototypeOf(c)) {
      if (c.tags) chain.unshift(...c.tags);
    }
    return chain;
  }

  object(): ContextMessageObject {
    return {
      type: this.typeChain(),
      content: this.content,
      ...this._extra("objectFields"),
      ...(this.rolename? {
        rolename: this.rolename,
      }: {})
    };
  }

  save(): any {
    return {
      meta: this.meta,
      content: this.content,
      type: this.typeChain(),
      rolename: this.rolename,
      providerMeta: this.providerMeta,
      ...this._extra("saveFields"),
    };
  }

  load(o: any) {
    this.meta = o.meta;
    this.content = o.content;
    this.rolename = o.rolename
    this.providerMeta = o.providerMeta
    const fields = ContextMessage._collect(this.constructor as any, "loadFields");
    for (const [key, dstProp] of Object.entries(fields)) {
      (this as any)[dstProp] = o[key];
    }
  }

  with(partial: Partial<this>) {
    Object.assign(this, partial)
    return this
  }

  clone() {
    const a = new (this.constructor as any)()
    a.load(this.save())
    return a as this
  }
}

export class ContextMessageMeta extends ContextMessage {
  static tags = ["meta"];
  constructor(info: string = "", public props = {}) {
    super();
    this.content = { type: "text", content: info };
  }
  save(): any {
    return Object.assign(super.save(), this.props)
  }
  load(o: any) {
    super.load(o)
    this.props = Object.assign({}, o, {
      meta: void 0,
      content: void 0
    })
  }
}

export class ContextMessageInput extends ContextMessage {
  static tags = ["input"];
}

export class ContextMessageInstruct extends ContextMessageInput {
  static tags = ["instruct"];
}

export class ContextMessageModuleInput extends ContextMessageInput {
  static tags = ["module"];
  static objectFields: FieldMap = { source: "source" };
  static saveFields: FieldMap   = { source: "source" };
  static loadFields: FieldMap   = { source: "source" };
  constructor(public source: string = "") {
    super();
    this.rolename = "module:" + source
  }
}

export class ContextMessageModuleInstruct extends ContextMessageInstruct {
  static tags = ["module_instruct"];
  static objectFields: FieldMap = { source: "source" };
  static saveFields: FieldMap   = { source: "source" };
  static loadFields: FieldMap   = { source: "source" };
  constructor(public source: string = "") {
    super();
    this.rolename = "module:" + source
  }
}

export class ContextMessageTrigger extends ContextMessageModuleInput {
  static tags = ["trigger"];
  static objectFields: FieldMap = { name: "name", meta: "objectMeta" };
  static saveFields: FieldMap   = { name: "name", objectMeta: "objectMeta" };
  static loadFields: FieldMap   = { name: "name", objectMeta: "objectMeta" };
  objectMeta: any = null;
  constructor(source: string = "", public name: string = "") {
    super(source);
    this.rolename = "module:" + source + ":" + name
  }
}

export class ContextMessageReminder extends ContextMessageModuleInput {
  static tags = ["reminder"];
  static objectFields: FieldMap = { name: "name", meta: "objectMeta" };
  static saveFields: FieldMap   = { name: "name", objectMeta: "objectMeta" };
  static loadFields: FieldMap   = { name: "name", objectMeta: "objectMeta" };
  objectMeta: any = null;
  constructor(source: string = "", public name: string = "") {
    super(source);
    this.rolename = "module:" + source + ":" + name
  }
}

export class ContextMessageUser extends ContextMessageInput {
  static tags = ["user"];
}

export class ContextMessageOutput extends ContextMessage {
  static tags = ["output"];
}

export class ContextMessageModelOutput extends ContextMessageOutput {
  static tags = ["model"];
  static objectFields: FieldMap = { reasoningContent: "reasoningContent", valid: "valid", refusal: "refusal" };
  static saveFields: FieldMap   = { reasoningContent: "reasoningContent", valid: "valid", refusal: "refusal" };
  static loadFields: FieldMap   = { reasoningContent: "reasoningContent", valid: "valid", refusal: "refusal" };
  reasoningContent: string | null = null;
  valid: boolean = true;
  refusal: null | string = null;

  prefix = false;
}

export class ContextMessageToolCall extends ContextMessageOutput {
  static tags = ["tool"];
  static objectFields: FieldMap = { state: "state", id: "id", tool: "tool" };
  static saveFields: FieldMap   = { state: "state", id: "id", tool: "tool", internalState: "internalState" };
  static loadFields: FieldMap   = { state: "state", id: "id", tool: "tool", internalState: "internalState" };

  state: "wait" | "run" | "finish" = "wait";
  internalState: any;

  constructor(
    public id: string = "",
    public tool: { type: "function"; name: string; args: string } =
      { type: "function", name: "", args: "" },
  ) { super(); }
}

messageTypes.message = ContextMessage
messageTypes.meta = ContextMessageMeta
messageTypes.input = ContextMessageInput
messageTypes.output = ContextMessageOutput
messageTypes.model = ContextMessageModelOutput
messageTypes.tool = ContextMessageToolCall
messageTypes.user = ContextMessageUser
messageTypes.reminder = ContextMessageReminder
messageTypes.trigger = ContextMessageTrigger
messageTypes.instruct = ContextMessageInstruct
messageTypes.module = ContextMessageModuleInput
messageTypes.module_instruct = ContextMessageModuleInstruct

export function registerMessageType(
  name: string,
  cls: new () => ContextMessage,
): void {
  messageTypes[name] = cls
}

export function saveContextMessage(ctx: ContextMessage[]): any {
  return ctx.map(a => a.save())
}

export function loadContextMessage(data: any): ContextMessage[] {
  return (data ?? []).map((o: any) => {
    const chain: string[] = Array.isArray(o?.type) ? o.type : (o?.type ? [o.type] : []);
    let Cls: (new () => ContextMessage) | undefined;
    for (let i = chain.length - 1; i >= 0; i--) {
      Cls = messageTypes[chain[i]];
      if (Cls) break;
    }
    const inst = Cls ? new Cls() : new ContextMessageMeta("", o);
    inst.load(o);
    return inst;
  });
}

export function flattenContentObject(co: ContentObject): ContentObjectConcrate[] {
  if (co.type == "array") {
    return co.content.map(a => flattenContentObject(a)).flat()
  }
  return [co]
}

export function contentObjectStringForm(co: ContentObject | string) {
  if (typeof(co) == "string") return co
  return flattenContentObject(co).map(a => {
    if (a.type == "empty") return `<empty>`
    if (a.type == "text") return a.content
    if (a.type == "external") {
      return `[external] [${a.subtype}] ${a.name} {${a.tags}} ${a.desc}`
    }
  }).join("\n")
}
export function contentObject(...inputs: (string | ContentObject)[]): ContentObject {
  if (inputs.length == 0) return {type: "empty"}
  if (inputs.length == 1) return typeof(inputs[0]) == "object"? inputs[0]: {type: "text", content: inputs[0]}
  return {type: "array", content: inputs.map(a => (typeof(a) == "object"? a: {type: "text", content: a}))}
}