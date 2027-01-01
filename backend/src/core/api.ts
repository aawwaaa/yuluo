import express from "express"
import type {} from "express-ws";
import { ServerApp } from "./app";
import { Client } from "./client";
import expressWs from "express-ws";
import { resourceApi } from "./resource/resource-api";

export function api(app: ServerApp) {
  const api = express.Router()
  expressWs(api as any)

  api.use(resourceApi(app))

  api.ws("/ws", (ws) => {
    console.log("conn!")
    new Client(ws, app.root)
  })

  return api
}