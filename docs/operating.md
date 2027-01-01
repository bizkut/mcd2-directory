# Running the server: details

## Costs

Idle connections sleep and cost no running time. A connected console causes a few requests an hour, and the
free plan has 100,000 a day. Lookups and messages add to that. Cloudflare's prices may change, so check them
yourself. The relay is free up to 1,000 GB a month.

Every visit to the front page is a request too, even if the answer comes from the cache. A page that stays
open loads itself again every 5 minutes, which makes 288 requests a day. So do not put it where many people
leave it open. The cache of a data center works only with your own domain.

## Front page

`GET /` shows how many players are online now, the most today (in UTC) and the most ever, and a list of up
to 50 parties: party code or matchmaking, where in the game, status, and players. `GET /stats.json` has the
same numbers. Both need no `User-Agent`. They are cached for 30 seconds, and the area of a party can be 2
minutes old. They show no names of players, codes, ids or addresses.

Every party, also that of a single player, has one [host connection](protocol.md#host-get-v1partyidhost-with-a-websocket-upgrade),
and guests have none. So the number of players is the sum over these connections. What hosts say about their
parties is not checked.

The object `Stats` stores the numbers:

- for each of the 16 parts of the tracker the last list of its parties: players, status, public or not, and the
  name of the area; no ids, addresses or times of a party
- the most players of the day and of all time, each with its time

A part sends its list about 10 seconds after a party begins or ends, or its number of players changes. Other
changes cause no requests. When someone opens the page, `Stats` asks the parts whose list is older than a
minute, or 10 minutes if it is empty. It also does so before it counts a new highest number, so that consoles that
are gone do not count. A party that vanishes without a word can count for 2 minutes.

The names of the areas are in `src/areas.ts`.

## Relay

The relay is optional. Without it everything else works, and hosts that ask for it get `unavailable`.
It uses [Cloudflare Realtime TURN](https://developers.cloudflare.com/realtime/turn/), which has 1,000
GB a month for free and costs money beyond that.

To switch it on, create a TURN key, in the dashboard under Realtime > TURN Server or with

```sh
npx cf realtime turn keys create --name mcd2
```

Cloudflare shows the secret only once. Put both values into the file `.env.local`, which git ignores:

```sh
TURN_KEY_ID=the uid of the key
TURN_KEY_API_TOKEN=the secret of the key
```

`npx cf dev` reads this file. Without it, it warns about missing secrets and works without a relay. To
give the two secrets to the deployed Worker, use

```sh
npx wrangler secret put TURN_KEY_ID --name mcd2-directory
npx wrangler secret put TURN_KEY_API_TOKEN --name mcd2-directory
```

or deploy once with `npx cf deploy --secrets-file .env.local`. Later deploys keep them. To switch the
relay off, delete the secrets.

Two variables in `cloudflare.config.ts` limit how many credentials the tracker hands out:

| Variable                           | Value | Meaning                                               |
| ---------------------------------- | ----- | ----------------------------------------------------- |
| `RELAY_GRANTS_PER_MONTH`           | 200   | For all consoles together; we count 2 GB for each one |
| `RELAY_GRANTS_PER_NETWORK_PER_DAY` | 20    | For the network of the host (IPv4 /24)                |

Days and months are in UTC. A request that ends without credentials does not count. The 2 GB are an
estimate: Cloudflare does not limit the traffic of credentials, so look at the usage in the dashboard
now and then.

The object `Budget` stores the number of grants of the current month, and for the current day the
number per network. Instead of the network it stores a SHA-256 of it with a random salt that changes
every day. It deletes the rows of a day when the day is over.

## Test and develop

```sh
npm install
npm test
npm run check
```

To test a client on this Mac over plain http:

```sh
VITE_DEV_SOURCE=127.0.0.1 npx cf dev --port 8788 --host 127.0.0.1
```

`VITE_DEV_SOURCE` allows http and replaces every caller address that is not public. It is also the
address that the TCP check connects to. To act as a friend from another network, send a public
address in `CF-Connecting-IP`, for example `8.8.8.8`. For consoles in the LAN, use `--host 0.0.0.0`
and set `VITE_DEV_SOURCE` to the address of the host console. The local proxy can deliver the close
after 10 silent seconds up to 10 seconds late.

A build removes this code, so the deployed Worker has no such switch.

## What it sees and keeps

- It sees the public address and port of every connected console, an id that the console chose, the number of players of a party, whether
  it is public, and where in the game it is. For matchmaking also level, story progress and difficulty.
- It does not see party codes, heroes, saves or the game. They go from console to console, encrypted.
- It keeps nothing about a console that disconnects. Storage has only the numbers for the front page and the counters of the
  relay. No addresses or ids are written to logs.
