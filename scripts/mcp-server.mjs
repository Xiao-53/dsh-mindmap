#!/usr/bin/env node
import { startMcpServer } from '../src/mcp/server.ts'

startMcpServer(process.argv.slice(2))
