const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, downloadMediaMessage, fetchLatestBaileysVersion } = require('@whiskeysockets/baileys')
const pino = require('pino')
const config = require('./config')

let msgCache = {}

async function start() {
  const { state, saveCreds } = await useMultiFileAuthState('./session')
  const { version } = await fetchLatestBaileysVersion()

  const sock = makeWASocket({
    version,
    logger: pino({ level: 'silent' }),
    printQRInTerminal: false,
    auth: state,
    browser: ['Private-Bot', 'Chrome', '1.0']
  })

  if (!sock.authState.creds.registered) {
    setTimeout(async () => {
      try {
        let code = await sock.requestPairingCode(config.ownerNumber)
        console.log('===========================')
        console.log('PAIR CODE:', code)
        console.log('WhatsApp > Linked Devices > Link with phone number')
        console.log('===========================')
      } catch(e){ console.log('pair error', e) }
    }, 3000)
  }

  sock.ev.on('creds.update', saveCreds)

  sock.ev.on('connection.update', (u) => {
    const { connection, lastDisconnect } = u
    if (connection === 'open') console.log('BOT CONNECTED ✅')
    if (connection === 'close') {
      if (lastDisconnect?.error?.output?.statusCode !== DisconnectReason.loggedOut) start()
      else console.log('LOGOUT WELA. session folder eka delete karala aye run karapan')
    }
  })

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return
    for (let m of messages) {
      try {
        const from = m.key.remoteJid
        const sender = m.key.participant || m.key.remoteJid
        const isOwner = sender.includes(config.ownerNumber)
        const msgId = m.key.id

        // ========== 1. REACT KARMA AUTO SAVE ==========
        // Photo ekata react dapuwama auto owner inbox ekata yanawa
        let reaction = m.message?.reactionMessage
        if (reaction && isOwner) {
          let targetId = reaction.key?.id
          let target = msgCache[targetId]
          if (target?.mediaBuffer) {
            await sock.sendMessage(config.ownerJid, {
              image: target.mediaBuffer,
              caption: `❤️ REACT SAVE\nFrom: ${target.sender}\nTime: ${target.time}\nReact: ${reaction.text || '❤️'}`
            })
            await sock.sendMessage(from, { text: '✅ React ekata save kara owner inbox ekata!' }, { quoted: m })
          } else if (target) {
            await sock.sendMessage(config.ownerJid, { text: `❤️ REACT SAVE - Text:\n${target.text}` })
          } else {
            await sock.sendMessage(from, { text: '❌ E msg eka bot ta hambune na. Kalin e msg eka bot innna thanakata ewanna one.' }, { quoted: m })
          }
          continue
        }

        // ========== 2. SAVE ALL MSGS FOR ANTIDELETE / ANTIEDIT / VV ==========
        let text = m.message?.conversation || m.message?.extendedTextMessage?.text || m.message?.imageMessage?.caption || m.message?.videoMessage?.caption || ''
        let isViewOnce = !!(m.message?.viewOnceMessage || m.message?.viewOnceMessageV2 || m.message?.viewOnceMessageV2Extension)
        // viewOnce athule text eka ganna
        if (isViewOnce) {
          let inner = m.message?.viewOnceMessage?.message || m.message?.viewOnceMessageV2?.message || m.message?.viewOnceMessageV2Extension?.message
          if (inner) {
            let k = Object.keys(inner)[0]
            text = inner[k]?.caption || inner[k]?.text || text
          }
        }

        if (text || isViewOnce || m.message?.imageMessage || m.message?.videoMessage) {
          let mediaBuffer = null
          try {
            if (m.message?.imageMessage || m.message?.videoMessage || isViewOnce) {
              mediaBuffer = await downloadMediaMessage(m, 'buffer', {})
            }
          } catch {}
          msgCache[msgId] = { text, sender, from, mediaBuffer, isViewOnce, time: new Date().toLocaleString() }
        }

        // ========== 3. COMMANDS - OWNER TA WITHARAK ==========
        if (!isOwner) continue
        if (!text.startsWith(config.prefix)) continue

        const args = text.slice(1).trim().split(' ')
        const cmd = args[0].toLowerCase()
        const reply = (txt) => sock.sendMessage(from, { text: txt }, { quoted: m })

        // .vv / .oto / .sv
        if (cmd === 'vv' || cmd === 'oto' || cmd === 'sv') {
          let quotedId = m.message?.extendedTextMessage?.contextInfo?.stanzaId
          let targetMsg = msgCache[quotedId]
          if (!targetMsg) return reply('ViewOnce msg ekakata reply karala .vv gahapan bn ❌\nKalinma e msg eka bot ta penna one.')

          if (targetMsg.mediaBuffer) {
            await sock.sendMessage(config.ownerJid, { image: targetMsg.mediaBuffer, caption: `✅ ViewOnce Saved\nFrom: ${targetMsg.sender}\nTime: ${targetMsg.time}` })
            await reply('✅ Owner inbox ekata save kara!')
          } else {
            await sock.sendMessage(config.ownerJid, { text: `✅ ViewOnce Text Saved:\n${targetMsg.text}` })
            await reply('✅ Save kara!')
          }
        }

        if (cmd === 'antidelete') {
          config.antidelete = args[1] === 'off' ? false : true
          return reply(`Antidelete ${config.antidelete ? 'ON ✅' : 'OFF ❌'}`)
        }

        if (cmd === 'antiedit') {
          config.antiedit = args[1] === 'off' ? false : true
          return reply(`Antiedit ${config.antiedit ? 'ON ✅' : 'OFF ❌'}`)
        }

        if (cmd === 'menu' || cmd === 'help') {
          return reply(`*PRIVATE BOT MENU*\n\n❤️ Photo ekata react karapan - auto save wenawa\n.vv - view once save karanna (reply karala)\n.oto - view once owner ta yawanna\n.sv - status save wage\n.antidelete on/off\n.antiedit on/off\n.menu`)
        }

      } catch(e){ console.log('msg error', e) }
    }
  })

  // ========== 4. ANTIDELETE ==========
  sock.ev.on('messages.delete', async (deleted) => {
    if (!config.antidelete) return
    for (let del of deleted.keys) {
      let old = msgCache[del.id]
      if (!old) continue
      let txt = `🚨 *ANTIDELETE*\n\nDelete kare: @${old.sender.split('@')[0]}\nTime: ${old.time}\nMsg: ${old.text || '(media msg)'}`
      await sock.sendMessage(config.ownerJid, { text: txt, mentions: [old.sender] })
      if (old.mediaBuffer) {
        await sock.sendMessage(config.ownerJid, { image: old.mediaBuffer, caption: 'Delete karapu media eka 👆' })
      }
    }
  })

  // ========== 5. ANTIEDIT ==========
  sock.ev.on('messages.update', async (updates) => {
    if (!config.antiedit) return
    for (let u of updates) {
      if (u.update?.editedMessage) {
        let old = msgCache[u.key.id]
        let newText = u.update.editedMessage?.extendedTextMessage?.text || u.update.editedMessage?.conversation || ''
        if (!old) continue
        await sock.sendMessage(config.ownerJid, { text: `✏️ *ANTIEDIT*\n\nEdit kare: @${old.sender.split('@')[0]}\n\nKalin Msg: ${old.text}\nAluth Msg: ${newText}`, mentions: [old.sender] })
      }
    }
  })
}

start()
