import { Router } from "express"
import { AgentManager } from "./agent/manager"
import { ClientBus } from "./client"
import { DataHandle } from "./data"
import { ResourceStore } from "./resource/resource"
import { ProviderManager } from "./provider"
import { api } from "./api"
import { ToolManager } from "./tool"
import { InstanceManager } from "./inst"

export class ServerApp {
  data: DataHandle
  res: ResourceStore

  agent: AgentManager
  provider: ProviderManager
  tool: ToolManager
  inst: InstanceManager

  root = new ClientBus()
  api: Router

  constructor(config: {
    dataDir: string
  }) {
    this.data = new DataHandle(config.dataDir)
    this.res = new ResourceStore(config.dataDir)
    this.provider = new ProviderManager(this)
    this.agent = new AgentManager(this)
    this.tool = new ToolManager()
    this.inst = new InstanceManager(this)

    this.api = api(this)
  }

  loadModule() {
    this.agent.loadModule()
    this.inst.loadModule()
  }
}