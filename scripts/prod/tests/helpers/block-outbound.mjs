// Guard fixtures that run the real CLI, including their child processes.
import { Socket } from 'node:net'

globalThis.fetch = async () => { throw new Error('offline CLI fixture blocked an unstubbed fetch') }
Socket.prototype.connect = function () {
  throw new Error('offline CLI fixture blocked an outbound socket')
}
