// A private recovery target can forward waiting connections to a verified,
// already serving ingress. It never starts or controls a database owner.
import net from 'node:net'

const port = Number(process.env.VM2API_FORWARD_PORT)
if (!Number.isInteger(port) || port < 1 || port > 65535 || !process.send)
  throw new Error('explicit private forwarding port and IPC channel required')
const sockets = new Set()
let drain = null
function check() {
  if (drain && !sockets.size) process.send({ type: 'drained', id: drain })
}
process.on('message', (message, socket) => {
  if (message?.type === 'client' && socket) {
    const target = net.connect({
      host: '127.0.0.1',
      port,
      allowHalfOpen: true,
    })
    sockets.add(socket)
    socket.on('error', () => target.destroy())
    target.on('error', () => socket.destroy())
    socket.once('close', () => {
      target.destroy()
      sockets.delete(socket)
      check()
    })
    target.once('close', () => {
      if (!target.readableEnded) socket.destroy()
    })
    socket.pipe(target).pipe(socket)
    socket.resume()
  } else if (message?.type === 'drain') {
    drain = message.id
    check()
  } else if (message?.type === 'resume' && drain === message.id) {
    drain = null
  } else if (message?.type === 'retire' && drain === message.id) {
    if (sockets.size) process.send({ type: 'busy', id: drain })
    else process.exit(0)
  }
})
function stopWhenIdle() {
  if (!sockets.size) process.exit(0)
  else
    for (const socket of sockets)
      socket.once('close', () => {
        if (!sockets.size) process.exit(0)
      })
}
process.on('disconnect', stopWhenIdle)
process.on('SIGTERM', stopWhenIdle)
process.send({ type: 'ready', port })
