require('dotenv').config();
const { Client, GatewayIntentBits } = require('discord.js');

const INTENTS = [
  GatewayIntentBits.Guilds,
  GatewayIntentBits.GuildMessages,
  GatewayIntentBits.MessageContent,
];

function makeClient(token) {
  const c = new Client({ intents: INTENTS });
  c.login(token);
  return c;
}

const botConfigs = [
  { token: process.env.DISCORD_BOT_TOKEN,   channelId: process.env.DISCORD_CHANNEL_ID   },
  { token: process.env.DISCORD_BOT_TOKEN_2, channelId: process.env.DISCORD_CHANNEL_ID_2 || process.env.DISCORD_CHANNEL_ID },
  { token: process.env.DISCORD_BOT_TOKEN_3, channelId: process.env.DISCORD_CHANNEL_ID_3 || process.env.DISCORD_CHANNEL_ID },
  { token: process.env.DISCORD_BOT_TOKEN_4, channelId: process.env.DISCORD_CHANNEL_ID_4 || process.env.DISCORD_CHANNEL_ID },
  { token: process.env.DISCORD_BOT_TOKEN_5, channelId: process.env.DISCORD_CHANNEL_ID_5 || process.env.DISCORD_CHANNEL_ID },
].filter((b) => b.token);

if (botConfigs.length === 0) throw new Error('No DISCORD_BOT_TOKEN set');

const bots = botConfigs.map(({ token, channelId }) => {
  const client = makeClient(token);
  return { client, channelId };
});

const clients = bots.map((b) => b.client);

let robin = 0;
function getNextBot() {
  const bot = bots[robin % bots.length];
  robin++;
  return bot;
}

// keep backward compat for getNextClient usage
function getNextClient() {
  return getNextBot().client;
}

bots.forEach(({ client }, i) => {
  const label = i === 0 ? 'Primary' : `Bot ${i + 1}`;
  client.once('clientReady', () => console.log(`[BOT] ${label} logged in as ${client.user.tag} | channel: ${botConfigs[i].channelId}`));
  client.on('error', (err) => console.error(`[BOT] ${label} error:`, err.message));
});

module.exports = { clients, bots, getNextBot, getNextClient, client: clients[0] };
