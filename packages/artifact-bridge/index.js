/**
 * Host half of the artifact-bridge bundle. Registers the `present_artifact` tool and the human
 * `/artifact` sharing command; the Client module
 * (client.js) renders the transcript card and the sidebar tab.
 *
 * The tool validates a workspace HTML file and returns its details. It does not read the file for the
 * browser: the tab reads the bytes itself through the session's file Remote, under the session sandbox.
 */
import { existsSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { dshPackageCandidates } from './locate.js'
import { registerArtifactCommand } from './commands.js'
import { ArtifactRequestError, resolveArtifact } from './present.js'
import { writeFolderPreview } from './folder.js'
import { rememberLocalArtifact } from './catalog.js'

export const inject = ['tools', 'workingDirectory']

/**
 * Load DSH's own tools package. A bundle linked from a local folder cannot resolve it by name (Node
 * resolves from the real path), so fall back to the installed package files the host process knows about.
 * Both routes reach the same installed code; nothing is bundled or copied.
 */
async function loadDshTools() {
  const problems = []
  try {
    return await import('@deepseek-ai/dsh-tools')
  } catch (error) {
    problems.push('by name: ' + (error instanceof Error ? error.message.split('\n')[0] : String(error)))
  }
  const candidates = dshPackageCandidates(
    { env: process.env, resourcesPath: process.resourcesPath, execPath: process.execPath },
    'dsh-tools',
    'lib/index.js',
  )
  for (const file of candidates) {
    if (!existsSync(file)) continue
    try {
      return await import(pathToFileURL(file).href)
    } catch (error) {
      problems.push(file + ': ' + (error instanceof Error ? error.message.split('\n')[0] : String(error)))
    }
  }
  throw new Error('artifact-bridge could not load @deepseek-ai/dsh-tools (' + problems.join('; ') + ')')
}

const { defineTool, ToolArgsError, ToolContextUnavailableError } = await loadDshTools()

const DESCRIPTION = [
  'Show an HTML file or folder from the working directory as an interactive artifact beside the conversation.',
  'Use self-contained HTML or a folder with index.html and relative CSS, classic scripts, images, fonts and media. The page has no network access and cannot use eval.',
  'To let the page use MCP tools, declare them in the file with <script type="application/artifact-manifest+json">{"tools":["mcp__server__tool"]}</script> and call await window.artifactBridge.call("mcp__server__tool", {args}) from the page.',
  'The user approves each tool, and a call can take a while because it runs through you as a normal tool call.',
  'If you receive a message starting with [artifact-bridge request ...], it is such a call: follow its instructions exactly and reply with the single line it asks for.',
].join(' ')

/** @param {import('@deepseek-ai/cordis').Context} ctx */
export function apply(ctx) {
  ctx.tools.register(defineTool({
    name: 'present_artifact',
    description: DESCRIPTION,
    parameters: {
      path: { type: 'string', required: true, description: 'Workspace HTML file or folder containing index.html (up to 2 MiB total, 128 files).' },
      title: { type: 'string', description: 'Short title for the artifact card. Defaults to the file name.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: { type: 'string', required: true, description: 'Workspace-relative path of the artifact.' },
          title: { type: 'string', required: true, description: 'Title shown on the card.' },
          bytes: { type: 'integer', required: true, description: 'File size in bytes.' },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: 'Artifact "' + value.title + '" (' + value.path + ', ' + value.bytes + ' bytes) is shown to the user as a card in the conversation and opens in the Artifact tab.',
      }],
    },
    async execute(args, exec) {
      if (exec.agent === undefined) throw new ToolContextUnavailableError('present_artifact requires an agent Session')
      const cwd = await ctx.workingDirectory.ensure(exec.agent, exec.signal)
      try {
        const info = await resolveArtifact({ cwd, input: args.path, title: args.title })
        if (info.kind === 'folder') {
          await writeFolderPreview({ cwd, input: args.path, files: info.files, canonicalPath: info.path })
        }
        // Presentation still works when the workspace catalog cannot be saved.
        await rememberLocalArtifact(cwd, info, { sessionId: exec.agent.session?.id }).catch(() => {})
        const { files, kind, ...result } = info
        return result
      } catch (error) {
        if (error instanceof ArtifactRequestError) throw new ToolArgsError([error.message])
        throw error
      }
    },
  }))

  // Sharing is a human command, never an agent tool: the model cannot publish or share anything. It
  // activates only where a command registry is composed, so present_artifact is unaffected elsewhere.
  ctx.inject(['commands'], (commandCtx) => {
    registerArtifactCommand(commandCtx, ctx.workingDirectory)
  })
}
