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
import * as http from "http";

// Carrega as variáveis do arquivo .env
dotenv.config();

// ─────────────────────────────────────────
//  CONFIGURAÇÃO
// ─────────────────────────────────────────

// Evita que o app crashe e o Render dê timeout/shutdown por erro não tratado
process.on("uncaughtException", (err) => {
  console.error("Uncaught Exception:", err);
});
process.on("unhandledRejection", (reason, promise) => {
  console.error("Unhandled Rejection at:", promise, "reason:", reason);
});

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
      .setRequired(true),
  ) // Diz que o comando funciona tanto instalado em servidor quanto em conta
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
//  FUNÇÕES AUXILIARES DE DOWNLOAD E COOKIES
// ─────────────────────────────────────────

function isYoutube(url: string): boolean {
  try {
    const hostname = new URL(url).hostname.toLowerCase();
    return hostname.includes("youtube.com") || hostname.includes("youtu.be");
  } catch {
    return url.includes("youtube.com") || url.includes("youtu.be");
  }
}

function isInstagram(url: string): boolean {
  try {
    const hostname = new URL(url).hostname.toLowerCase();
    return hostname.includes("instagram.com");
  } catch {
    return url.includes("instagram.com");
  }
}

function writeCookieFile(envVarValue: string | undefined, targetPath: string) {
  if (!envVarValue) {
    console.log(
      `Variável de ambiente para cookies em ${targetPath} não fornecida ou vazia.`,
    );
    return;
  }
  try {
    const dir = path.dirname(targetPath);
    fs.mkdirSync(dir, { recursive: true });

    // Substitui quebras de linha escapadas \n por quebras de linha reais
    const formattedContent = envVarValue.replace(/\\n/g, "\n");
    fs.writeFileSync(targetPath, formattedContent, "utf8");
    console.log(`Arquivo de cookies criado com sucesso em: ${targetPath}`);
  } catch (error) {
    console.error(`Erro ao criar arquivo de cookies em ${targetPath}:`, error);
  }
}

function logAuthOrLoginError(err: any, platform: string) {
  const errMsg = err?.stderr || err?.message || "";
  const lower = errMsg.toLowerCase();

  if (
    lower.includes("sign in") ||
    lower.includes("login") ||
    lower.includes("log in") ||
    lower.includes("private") ||
    lower.includes("age") ||
    lower.includes("confirm your age") ||
    lower.includes("cookies")
  ) {
    console.error(
      `\n[ERRO DE AUTENTICAÇÃO / LOGIN REQUERIDO - ${platform.toUpperCase()}]`,
    );
    console.error(
      `O download falhou porque o conteúdo é privado, restrito por idade ou requer login.`,
    );
    console.error(
      `Se os cookies foram fornecidos, eles podem ter expirado e precisam ser atualizados nas variáveis de ambiente.`,
    );
    console.error(`Detalhes do erro do yt-dlp:\n${errMsg.trim()}\n`);
  }
}

interface DownloadAttempt {
  description: string;
  useCookies: boolean;
  useFormat: boolean;
  cookiePath?: string;
}

async function downloadMedia(
  link: string,
  outputTemplate: string,
): Promise<string> {
  const isYt = isYoutube(link);
  const isIg = isInstagram(link);

  const youtubeCookies = "/tmp/youtube.txt";
  const instagramCookies = "/tmp/instagram.txt";

  const hasYtCookies = fs.existsSync(youtubeCookies);
  const hasIgCookies = fs.existsSync(instagramCookies);

  const attempts: DownloadAttempt[] = [];

  if (isYt) {
    // Para o YouTube, se os cookies existirem, tentamos usá-los logo na primeira tentativa.
    if (hasYtCookies) {
      attempts.push({
        description: "YouTube (com cookies, com filtro de formato)",
        useCookies: true,
        useFormat: true,
        cookiePath: youtubeCookies,
      });
      attempts.push({
        description:
          "YouTube (com cookies, sem filtro de formato para imagens/outros)",
        useCookies: true,
        useFormat: false,
        cookiePath: youtubeCookies,
      });
    }
    // Fallbacks sem cookies (ou caso o arquivo de cookies não exista)
    attempts.push({
      description: "YouTube (sem cookies, com filtro de formato)",
      useCookies: false,
      useFormat: true,
    });
    attempts.push({
      description:
        "YouTube (sem cookies, sem filtro de formato para imagens/outros)",
      useCookies: false,
      useFormat: false,
    });
  } else if (isIg) {
    // Para o Instagram: tenta sem cookies primeiro (com filtro e depois sem filtro para imagens),
    // e depois tenta com cookies caso os cookies existam.
    attempts.push({
      description: "Instagram (sem cookies, com filtro de formato)",
      useCookies: false,
      useFormat: true,
    });
    attempts.push({
      description:
        "Instagram (sem cookies, sem filtro de formato para imagens/outros)",
      useCookies: false,
      useFormat: false,
    });

    if (hasIgCookies) {
      attempts.push({
        description: "Instagram (com cookies, com filtro de formato)",
        useCookies: true,
        useFormat: true,
        cookiePath: instagramCookies,
      });
      attempts.push({
        description:
          "Instagram (com cookies, sem filtro de formato para imagens/outros)",
        useCookies: true,
        useFormat: false,
        cookiePath: instagramCookies,
      });
    }
  } else {
    // Outras plataformas
    attempts.push({
      description: "Geral (com filtro de formato)",
      useCookies: false,
      useFormat: true,
    });
    attempts.push({
      description: "Geral (sem filtro de formato para imagens/outros)",
      useCookies: false,
      useFormat: false,
    });
  }

  // Remove tentativas duplicadas (ex: se useCookies for false nas duas primeiras por falta de cookies)
  const uniqueAttempts: DownloadAttempt[] = [];
  const keysSeen = new Set<string>();
  for (const att of attempts) {
    const key = `${att.useCookies}-${att.useFormat}-${att.cookiePath || ""}`;
    if (!keysSeen.has(key)) {
      keysSeen.add(key);
      uniqueAttempts.push(att);
    }
  }

  let lastError: any = null;

  for (let i = 0; i < uniqueAttempts.length; i++) {
    const att = uniqueAttempts[i];
    console.log(
      `Tentando baixar [${i + 1}/${uniqueAttempts.length}]: ${att.description}...`,
    );
    try {
      const args: string[] = [];
      if (att.useFormat) {
        args.push(
          "--format",
          "mp4/bestvideo[ext=mp4]+bestaudio[ext=m4a]/best[ext=mp4]/best",
        );
      }
      args.push("--output", outputTemplate);
      args.push("--print", "after_move:filepath");
      args.push("--no-playlist");
      args.push("--quiet");

      if (att.useCookies && att.cookiePath && fs.existsSync(att.cookiePath)) {
        args.push("--cookies", att.cookiePath);
      }

      args.push(link);

      const { stdout } = await execFileAsync("yt-dlp", args);
      const filePath = stdout.trim();

      if (filePath && fs.existsSync(filePath)) {
        console.log(
          `Download concluído com sucesso via ${att.description}: ${filePath}`,
        );
        return filePath;
      }
    } catch (err) {
      console.warn(
        `Tentativa [${i + 1}/${uniqueAttempts.length}] (${att.description}) falhou.`,
      );
      const platform = isYt ? "youtube" : isIg ? "instagram" : "geral";
      logAuthOrLoginError(err, platform);
      lastError = err;
    }
  }

  throw (
    lastError ||
    new Error("Falha ao baixar o arquivo após todas as tentativas.")
  );
}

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
  let fileTooBig = false;
  let sizeMB = 0;

  try {
    // Realiza o download usando a lógica com retries e cookies
    downloadedFile = await downloadMedia(link, outputTemplate);

    // Verifica o tamanho antes de tentar enviar
    const stats = fs.statSync(downloadedFile);
    if (stats.size > MAX_FILE_SIZE) {
      fileTooBig = true;
      sizeMB = Math.round(stats.size / (1024 * 1024));
      throw new Error("FILE_TOO_BIG");
    }

    // Envia o arquivo como anexo e mantém o link original
    await interaction.editReply({ content: `Link original: <${link}>`, files: [downloadedFile] });
  } catch (error: any) {
    console.error("Erro ao processar link:", error);
    
    const isSizeError = error.message === "FILE_TOO_BIG";

    if (isInstagram(link)) {
      const kkLink = link.replace(/(https?:\/\/)?(www\.)?instagram\.com/i, "$1kkinstagram.com");
      
      const reason = isSizeError 
        ? `Vídeo muito grande (${sizeMB}MB). O Discord aceita no máximo 25MB.`
        : `Não consegui baixar o vídeo do Instagram.`;
        
      await interaction.editReply(
        `${reason} Tentando player alternativo:\n${kkLink}\n\nLink original: <${link}>`
      );
    } else {
      if (isSizeError) {
        await interaction.editReply(
          `Vídeo muito grande (${sizeMB}MB). O Discord aceita no máximo 25MB.\n\nLink original: <${link}>`
        );
      } else {
        await interaction.editReply(
          `Não consegui processar esse link. Pode ser que a plataforma não seja suportada ou o vídeo seja privado.\n\nLink original: <${link}>`
        );
      }
    }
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
  // Cria os arquivos de cookies dinamicamente a partir das variáveis de ambiente
  writeCookieFile(process.env.YT_COOKIES, "/tmp/youtube.txt");
  writeCookieFile(process.env.IG_COOKIES, "/tmp/instagram.txt");

  // Servidor HTTP simples para o Render não matar o app no cold start (Web Services)
  const PORT = process.env.PORT || 3000;
  http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("Bot de Embeds do Discord está rodando!");
  }).listen(PORT, () => {
    console.log(`Servidor HTTP ouvindo na porta ${PORT} para health checks do Render.`);
  });

  // Primeiro registra os comandos na API do Discord
  await registerCommands();

  // Depois conecta o bot
  await client.login(TOKEN);
}

main();
