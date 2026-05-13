import open from 'open'

const appMap: Record<string, string> = {
  chrome: 'chrome',
  vscode: 'Code',
  discord: 'Discord',
  spotify: 'Spotify',
  notepad: 'notepad'
}

export async function handleCommand(command: string) {
  const cmd = command.toLowerCase()

  if (cmd.startsWith('open ')) {
    const appName = cmd.replace('open ', '').trim()

    const app = appMap[appName]

    if (!app) {
      return `App "${appName}" not found`
    }

    try {
      await open('', {
        app: {
          name: app
        }
      })

      return `Opening ${appName}`
    } catch (err) {
      console.error(err)

      return `Failed to open ${appName}`
    }
  }

  return 'Unknown command'
}
