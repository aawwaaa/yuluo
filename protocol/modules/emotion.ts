import type { ClientBusI } from "../base.js"

export type EmotionModuleData = {
  current: string
}

export type ClientBusIEmotion = ClientBusI<EmotionModuleData>
