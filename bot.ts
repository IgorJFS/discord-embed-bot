import {
  Client,
  GatewayIntentBits,
  REST,
  Routes,
  SlashCommandBuilder,
  ChatInputCommandInteraction,
} from "discord.js";
import { execFile } from "child_process";
import { promisify } from "util";
import * as fs from "fs";
import * as path from "path";
import * as dotenv from "dotenv";

// Carrega as variáveis do arquivo .env
dotenv.config();

// ─────────────────────────────────────────
//  CONFIGURAÇÃO
// ─────────────────────────────────────────

const TOKEN = process.env.DISCORD_TOKEN!;
const CLIENT_ID = process.env.DISCORD_CLIENT_ID!;

// 25MB em bytes - limite de upload do Discord
const MAX_FILE_SIZE = 100000 * 1024 * 1024;

// Pasta temporária onde os vídeos ficam antes de enviar
const DOWNLOAD_DIR = "./tmp";

// execFile não existe nativamente como Promise, então convertemos
// com promisify para poder usar await
const execFileAsync = promisify(execFile);

// ─────────────────────────────────────────
//  REGISTRAR O SLASH COMMAND NO DISCORD
// ─────────────────────────────────────────

// Isso define como o comando aparece na interface do Discord
const embedCommand = new SlashCommandBuilder()
  .setName("embed")
  .setDescription("Baixa e manda um Reel, TikTok ou Short direto no chat")
  .addStringOption((option) =>
    option
      .setName("link")
      .setDescription("Cole aqui o link do vídeo")
      .setRequired(true)
  )  // Diz que o comando funciona tanto instalado em servidor quanto em conta
  .setIntegrationTypes([0, 1])
  // Diz que pode ser usado em servidor, DM com o bot, e DM com outros usuários
  .setContexts([0, 1, 2]);

// O REST é o cliente HTTP que fala com a API do Discord
// Usamos ele só para registrar os comandos (não para o bot em si)
const rest = new REST().setToken(TOKEN);

async function registerCommands() {
  console.log("Registrando slash commands...");

  // PUT /applications/{CLIENT_ID}/commands substitui todos os comandos globais
  await rest.put(Routes.applicationCommands(CLIENT_ID), {
    body: [embedCommand.toJSON()],
  });

  console.log("Slash commands registrados!");
}

// ─────────────────────────────────────────
//  SETUP DO BOT
// ─────────────────────────────────────────

// Intents dizem ao Discord quais eventos o bot quer receber
// Para slash commands, o padrão já basta
const client = new Client({ intents: [GatewayIntentBits.Guilds] });

// ─────────────────────────────────────────
//  EVENTO: BOT FICOU ONLINE
// ─────────────────────────────────────────

client.once("ready", () => {
  console.log(`Bot online como ${client.user?.tag}`);
});

// ─────────────────────────────────────────
//  EVENTO: ALGUÉM USOU UM COMANDO
// ─────────────────────────────────────────

client.on("interactionCreate", async (interaction) => {
  // Ignora qualquer coisa que não seja slash command
  if (!interaction.isChatInputCommand()) return;

  // Ignora qualquer comando que não seja o /embed
  if (interaction.commandName !== "embed") return;

  await handleEmbed(interaction);
});

// ─────────────────────────────────────────
//  LÓGICA DO /embed
// ─────────────────────────────────────────

async function handleEmbed(interaction: ChatInputCommandInteraction) {
  const link = interaction.options.getString("link", true);

  // defer() avisa o Discord "estou processando, aguarda"
  // sem isso o Discord cancela após 3 segundos
  await interaction.deferReply();

  // Garante que a pasta temporária existe
  fs.mkdirSync(DOWNLOAD_DIR, { recursive: true });

  // Nome único para o arquivo, evita conflito se dois
  // usuários usarem o comando ao mesmo tempo
  const outputTemplate = path.join(DOWNLOAD_DIR, "%(id)s.%(ext)s");

  let downloadedFile: string | null = null;

  try {
    // Roda o yt-dlp como processo externo e aguarda terminar
    // É exatamente como rodar no terminal: yt-dlp -o "..." --print after_move:filepath <link>
    const { stdout } = await execFileAsync("yt-dlp", [
      "--format", "mp4/bestvideo[ext=mp4]+bestaudio[ext=m4a]/best[ext=mp4]/best",
      "--output", outputTemplate,
      "--print", "after_move:filepath", // imprime o caminho do arquivo após o download
      "--no-playlist",
      "--quiet",
      link,
    ]);

    // stdout contém o caminho do arquivo baixado
    downloadedFile = stdout.trim();

    if (!downloadedFile || !fs.existsSync(downloadedFile)) {
      await interaction.editReply("Não consegui baixar o vídeo. Tenta outro link.");
      return;
    }

    // Verifica o tamanho antes de tentar enviar
    const stats = fs.statSync(downloadedFile);
    if (stats.size > MAX_FILE_SIZE) {
      const sizeMB = Math.round(stats.size / (1024 * 1024));
      await interaction.editReply(
        `Vídeo muito grande (${sizeMB}MB). O Discord aceita no máximo 25MB.`
      );
      return;
    }

    // Envia o arquivo como anexo
    await interaction.editReply({ files: [downloadedFile] });

  } catch (error) {
    console.error("Erro ao processar link:", error);
    await interaction.editReply(
      "Não consegui processar esse link. Pode ser que a plataforma não seja suportada ou o vídeo seja privado."
    );

  } finally {
    // finally sempre executa, mesmo se deu erro
    // garante que o arquivo temporário seja deletado
    if (downloadedFile && fs.existsSync(downloadedFile)) {
      fs.unlinkSync(downloadedFile);
    }
  }
}

// Dentro do handleEmbed, depois do download
const mem = process.memoryUsage();
console.log(`RAM usada: ${Math.round(mem.rss / 1024 / 1024)}MB`);

// ─────────────────────────────────────────
//  INICIA TUDO
// ─────────────────────────────────────────

async function main() {
  // Primeiro registra os comandos na API do Discord
  await registerCommands();

  // Depois conecta o bot
  await client.login(TOKEN);
}

main();
