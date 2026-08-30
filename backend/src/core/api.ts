import express from "express"
import type {} from "express-ws";
import { ServerApp } from "./app";
import { Client } from "./client";
import expressWs from "express-ws";

export function api(app: ServerApp) {
  const api = express.Router()
  expressWs(api as any)

  let client: Client | null = null;

  api.ws("/ws", (ws) => {
    console.log("conn!")
    if (!client) {
      client = new Client(ws, app.root)
    } else {
      client.replace(ws)
    }
  })

  return api
}