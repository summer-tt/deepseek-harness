/** Load local provider configuration only inside the fork that exercises the provider. */
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'

const path = resolve(import.meta.dirname, '../.env')
if (existsSync(path)) process.loadEnvFile(path)
