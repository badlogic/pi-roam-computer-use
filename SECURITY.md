# Security

## Report a vulnerability

Privately, please, not in an issue: on GitHub, this repository's **Security** tab, **Report a vulnerability**. Say what
someone can do that they should not, how, and with which version of the plugin and of macOS or Windows.

## What the plugin protects

- **Agents have nothing until a person who is Admin of a place adds the computer use tools there.** An agent can't add them
  itself. They work only on machines the agent may use, and never on the screen as a whole.
- **Watching and controlling a screen are two rights, of people only.** Both are an Admin's unless given to someone, and both
  need Use of the machine. They are checked while the screen is open; a right taken away or a sign-in ended ends it at once.
- **Only the pinned driver is run.** The plugin runs the one driver whose SHA-256 is in `driver.json`: checked after the
  download, and again on the computer by the command that starts it. The one exception is a local build that whoever starts the
  Pi names in `MAC_CU_DRIVER_MACOS` or `MAC_CU_DRIVER_WINDOWS`.
- **The person at the computer wins.** Agents are refused the app in front, and everything while the screen is locked; an
  action under way stops when either comes. On a Mac, ending the recording in macOS's own menu ends every view and its
  control, and none starts again by itself. Windows has no such menu: there the person can lock the screen, which ends every
  view, and while they use the mouse or keyboard nobody else's counts.
- **The driver sees the computer's own mouse and keys only to stay out of their way.** On a Mac from the first time someone
  controls the screen until it ends: it remembers when the last one came that was not its own, and asks macOS whether any
  button or key is down. On Windows from the driver's start to its end, so also while only agents use it: it remembers when the
  last one came, and which keys and buttons are down until they come up. While a program run as administrator is in front
  Windows tells it only that something was used, and when. What is typed is neither kept nor sent.

A way around one of these is a vulnerability.

## What it does not protect

- **An agent with the tools can do in apps what that computer's user can**, with everything the user is signed in to. That
  includes a browser signed in to your Pi: there the agent can do what that person may, also give itself more.
- **Whoever can write to such an agent can have it do that**, and so may text on a screen: a web page or a mail can hold
  instructions for the agent. The tools tell it not to follow them; that is advice, not a wall.
- **Someone who controls a screen** has that Mac's mouse and keyboard, like someone sitting at it.
- **On a Windows PC nothing shows that its screen is watched.** Tell the people who use it.
- **Other programs of the same user on that computer** are not kept out. On a Mac, macOS gives its permissions to the program that runs your
  Pi's commands there, so other commands it runs have them too.
