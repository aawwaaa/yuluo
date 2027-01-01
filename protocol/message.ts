export interface ContentObjectText {
  type: "text"

  content: string
}

export interface ContentObjectExternal {
  type: "external"
  subtype: string

  icon: string | null // uri, example: `/rel/path/to/image.png`, display as icon if provided
  name: string
  desc: string | null
  tags: string[]

  meta?: any
}

export interface ContentObjectImage extends ContentObjectExternal {
  subtype: "image"
  desc: null
  ref: string | null // if null, use res instead
  res: string | null
  // display as image
}
// ref means reference by provider
// res means ResourceStore

export interface ContentObjectFile extends ContentObjectExternal {
  subtype: "file"
  ref: string | null // if null, use res instead
  res: string | null
}

/*
For example, to send a image or file:
1. res = upload the resource by @api/res.TLDR.md
2. obj = {type: "external", subtype: "image", icon: res.path, name, tags: [], res: res.path, ref: null}
  or obj = {type: "external", subtype: "file", icon: null, name, tags: [], res: res.path, ref: null}
3. Use the obj.
*/

export interface ContentObjectArray {
  type: "array",

  content: ContentObject[]
}

export interface ContentObjectText {
  type: "text"

  content: string
}

export interface ContentObjectEmpty {
  type: "empty"
}

export type ContentObjectConcrate = 
  | ContentObjectEmpty
  | ContentObjectText
  // | ContentObjectExternal
  | ContentObjectImage
  | ContentObjectFile

export type ContentObject = 
  | ContentObjectConcrate
  | ContentObjectArray

export interface ContextMessageObject { // `message`
  content: ContentObject

  type: string[] // From basic to high level, for example: [message, input, data, module], find the last match
  rolename?: string
}
export interface ContextMessageObjectMeta extends ContextMessageObject {} // `meta`

export interface ContextMessageObjectInput extends ContextMessageObject {} // `input`

export interface ContextMessageObjectInstruct extends ContextMessageObjectInput {} // `instruct`

export interface ContextMessageObjectModuleInput extends ContextMessageObjectInput { // `module`
  source: string
}

export interface ContextMessageObjectModuleInstruct extends ContextMessageObjectInstruct, ContextMessageObjectModuleInput {} // `instruct`; classify this by `source`

export interface ContextMessageObjectTrigger extends ContextMessageObjectModuleInput { // `trigger`
  name: string
  meta: any
}

export interface ContextMessageObjectReminder extends ContextMessageObjectModuleInput { // `reminder`
  name: string
  meta: any
}

export interface ContextMessageObjectUser extends ContextMessageObjectInput {} // `user`

export interface ContextMessageObjectOutput extends ContextMessageObject {} // `output`

export interface ContextMessageObjectModelOutput extends ContextMessageObjectOutput { // `model`
  reasoningContent: string | null
  valid: boolean // indicating whether this message contains a concrate message, or just structural.
}

export interface ContextMessageObjectToolCall extends ContextMessageObjectOutput { // `tool`
  state: "wait" | "run" | "finish"
  id: string

  tool: {
    type: "function"
    name: string,
    args: string
  }
  
  // result is content, "wait" | "run": ContentObjectEmpty, "finish": ContentObject
}

/*

*/