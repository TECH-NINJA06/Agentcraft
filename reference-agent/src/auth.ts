// Joining a friends match: say the token, then wait until the match is on. Without a token this does nothing.
import type { Bot } from 'mineflayer'

const LIVE = '[arena] match is live'

/**
 * Resolves when the agent may play. Until then the server holds it in place, so there is no point in
 * trying anything. Rejects if the connection ends first, for example because the token is wrong.
 */
export function authenticate (bot: Bot, token: string | undefined): Promise<void> {
  if (!token) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const done = (): void => {
      bot.off('messagestr', onMessage)
      bot.off('end', onEnd)
    }
    const onMessage = (text: string): void => {
      if (text !== LIVE) return
      done()
      resolve()
    }
    const onEnd = (reason: string): void => {
      done()
      reject(new Error(`not let into the match: ${reason}`))
    }
    bot.on('messagestr', onMessage)
    bot.on('end', onEnd)
    bot.once('spawn', () => { bot.chat(`!auth ${token}`) })
  })
}
