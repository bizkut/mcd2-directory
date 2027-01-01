# mcd2-directory

The meeting point of the **Minecraft Dungeons II community multiplayer server**. It works together with
[mcd2-multiplayer](https://github.com/bizkut/mcd2-multiplayer), which brings online play to jailbroken PS5 consoles.

**You only want to play?** Then you do not need this. Get [mcd2-multiplayer](https://github.com/bizkut/mcd2-multiplayer); it already knows a server.

## What it does

- Helps friends find each other with a **party code**
- Brings players together in **matchmaking**
- Helps two consoles connect when their routers are in the way
- Shows on its **front page** how many people are playing, and where

The game itself does not run here. It goes directly from console to console, and heroes stay on the consoles of their owners. The server
never sees party codes, names or saves.

## Run your own

It runs on Cloudflare and is free for small groups. You need:

- a free [Cloudflare account](https://dash.cloudflare.com/sign-up)
- [Node.js 24](https://nodejs.org)

**1. Get the files and sign in**

```sh
git clone https://github.com/bizkut/mcd2-directory
cd mcd2-directory
npm install
npx cf auth login
```

**2. Choose the address (optional)**

If you have a domain in your Cloudflare account, copy `operator.example.json` to `operator.json` and put in the address you want, for example
`play.example.com`, and your account id. Without a domain skip this step; you get an address that ends in `workers.dev`.

**3. Start it**

```sh
npm run deploy
```

Open the address in a browser. You see the front page with 0 players.

**4. Tell the consoles**

Every player who wants to use your server puts this line into `server.conf`
([how to](https://github.com/bizkut/mcd2-multiplayer#use-another-server)):

```
tracker=play.example.com
```

Players only meet when they use the same server.

## Update

```sh
git pull
npm install
npm run deploy
```

Running games continue.

## More

- [Details for running it](docs/operating.md): costs and limits, the optional relay, tests
- [Protocol](docs/protocol.md): for developers

This is an unofficial project. It is not made or supported by the makers of the game.

[MIT license](LICENSE)
