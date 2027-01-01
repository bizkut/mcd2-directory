# Protocol

What the consoles and the server say to each other. Only needed if you work on the code.

Both consoles derive a 32-digit hexadecimal `id` from the host's party code with a slow hash. The code itself never reaches the
server. An entry exists only while the console's WebSocket is open.

HTTPS only, with the `User-Agent` `mcd2-payload/N`, where N is the protocol version of the console.
A version that is too old gets 410 `update_required`. Errors are JSON: `{"error":"..."}`.

## Host: `GET /v1/party/{id}/host` with a WebSocket upgrade

The host must connect from a public IPv4 address. It sends this text message within 10 seconds:

```json
{ "host": "HOST_ID", "port": 7777, "lan": "192.168.1.20", "owner": "64 lowercase hex digits" }
```

- `host`: 1 to 79 characters of `A-Z a-z 0-9 _ -`
- `port`: 1024 to 65535
- `lan`: private IPv4 address (10/8, 172.16/12 or 192.168/16)
- `owner`: a secret of the host that protects its entry; only its SHA-256 is kept

All four are required, nothing else is allowed, and a message has at most 1024 bytes. The reply is

```json
{ "address": "203.0.113.7", "direct": true }
```

`direct` tells whether the tracker could open a TCP connection to that address and port within 3
seconds. It sends nothing over this connection.

The host may send the message again after 30 seconds, with the same `host` and `owner`, to repeat the
check or to change `port` and `lan`. It sends the text `ping` every 45 seconds and gets `pong`.

At any time after its first message, also before the first reply, the host can get a call: a friend
that cannot reach it asks it to connect to this address and port instead.

```json
{ "call": { "host": "FRIEND_ID", "address": "198.51.100.7", "port": 7777 } }
```

After its first message the host may also say how its party is doing, for the [front page](operating.md#front-page):

```json
{
	"status": { "players": 2, "state": "mission", "public": true, "area": "SW.Area.Plains.A1" }
}
```

- `players`: 1 to 4, with the host
- `state`: `camp`, `searching` or `mission`
- `public`: `true` if the party is open for matchmaking
- `area`: empty, or the game's tag of the area: `SW.Area.` and 1 to 40 characters of `A-Z a-z 0-9 _ .`

All four are required and nothing else is allowed. There is no reply. The host sends it once on every new
connection, and then only when something changes, at most every 15 seconds. The tracker ignores one that
comes less than 10 seconds after the last one on the same connection. A status does not keep the host's entry
alive and does not count as a repeated message. One with a wrong format, or before the host's first message,
closes its socket with 4400. A host that never sends one counts as one player in camp.

| Close code | Meaning                                                             |
| ---------- | ------------------------------------------------------------------- |
| 4000       | Replaced by a new connection of the same owner                      |
| 4009       | The party belongs to another owner                                  |
| 4400       | Invalid message, changed `host`, or repeated too soon               |
| 4408       | No message within 10 seconds, or no ping or message for 120 seconds |

Refused before the upgrade: 400 `public_ipv4_required`, 403 `forwarded_host_forbidden`, 426
`websocket_required`, 429 `rate_limited`, 429 `source_host_limit` (8 hosts per address in each of the
16 objects), 503 `tracker_full` (1024 sockets per object).

## Friend: `GET /v1/party/{id}`

```json
{ "host": "HOST_ID", "address": "203.0.113.7", "port": 7777, "direct": true, "version": 1 }
```

`version` is that of the host. No such party: `{"error":"not_found"}`. A friend with the same public IPv4 address as the host gets the `lan`
address, with `direct` set to `true`. While the first check is running, `direct` is `false`.

## Friend: `POST /v1/party/{id}/call`

For a friend that cannot reach the host (`direct` is `false`) but can be reached itself. The tracker
passes the request on to the host's socket, with the public address that the friend connects from.
The body has at most 512 bytes and exactly these fields, with the same limits as above:

```json
{ "host": "FRIEND_ID", "port": 7777 }
```

The reply is 202 `{"called":true}`. It means that the message was sent, not that the host connects.
The tracker does not check the friend's port.

| Error                          | Meaning                                                        |
| ------------------------------ | -------------------------------------------------------------- |
| 400 `invalid_request`          | Invalid body, or `host` is that of the party's host            |
| 400 `public_ipv4_required`     | The friend does not connect from a public IPv4 address         |
| 403 `forwarded_host_forbidden` | The request comes through another Worker                       |
| 404 `not_found`                | No such party                                                  |
| 409 `same_network`             | Same public address as the host: use the `lan` address instead |
| 429 `rate_limited`             | Too many requests of this network                              |
| 429 `too_soon`                 | Less than 2 seconds after the last call to this party          |

## Guest: `GET /v1/party/{id}/tunnel` with a WebSocket upgrade

For a guest and a host that both cannot be reached. They exchange short texts through the tracker,
for example their addresses, and then both connect to each other at the same time. The tracker does
not look at the texts.

The guest must connect from a public IPv4 address. It sends one message within 10 seconds:

```json
{ "host": "GUEST_ID", "data": "TEXT" }
```

`data` has 1 to 600 printable ASCII characters, and a message at most 1024 bytes. The host gets it on
its socket, with an id for this guest:

```json
{ "tunnel": { "id": "0a1b2c3d", "host": "GUEST_ID", "data": "TEXT" } }
```

The host answers on the same socket, at most 4 times for each id:

```json
{ "tunnel": { "id": "0a1b2c3d", "data": "TEXT" } }
```

The guest gets `{"data":"TEXT"}`. The tracker ignores further answers, and those to an id that it does
not know or whose guest has gone. Answers do not keep the host's entry alive and do not count as a
repeated message. An answer with a wrong format, or before the host's first message, closes its socket
with 4400.

| Close code | Meaning                                                                          |
| ---------- | -------------------------------------------------------------------------------- |
| 4400       | Invalid message, a second message, or `host` is that of the party's host         |
| 4404       | No such party                                                                    |
| 4408       | No message within 10 seconds, or the end of the time: 29 seconds after the start |

Refused before the upgrade: the same errors as for a host, and 429 `party_tunnel_limit` (4 guests per
party at a time). `source_host_limit` counts guests and hosts separately, 8 of each.

If a direct connection is not possible, the host can ask for a relay, once for each id:

```json
{ "relay": "0a1b2c3d" }
```

It gets one of these:

```json
{ "relay": { "id": "0a1b2c3d", "username": "TEXT", "credential": "TEXT" } }
{ "relay": { "id": "0a1b2c3d", "error": "unavailable" } }
{ "relay": { "id": "0a1b2c3d", "error": "limit" } }
```

The credentials are for the TURN server `turn.cloudflare.com` and expire after 6 hours. `unavailable`
means that this tracker has no relay, that Cloudflare did not give credentials within 5 seconds, or
that the guest has gone. `limit` means that the [budget](operating.md#relay) is used up. A second request for the
same id gets no reply.

## Matchmaking: `GET /v1/match` with a WebSocket upgrade

For consoles that search and for public games with room. Only consoles with the same protocol version
meet. The console must connect from a public IPv4 address. It sends this entry within 10 seconds, and
again when something changes:

```json
{
	"host": "HOST_ID",
	"port": 7777,
	"lan": "192.168.1.20",
	"key": "64 lowercase hex digits",
	"owner": "64 lowercase hex digits",
	"state": "searching",
	"playing": false,
	"players": 1,
	"free": 3,
	"story": 4,
	"level": 25,
	"difficulty": 1
}
```

- `host`, `port`, `lan`, `owner`: as above; `host` and `owner` may not change on a socket
- `key`: 64 lowercase hexadecimal digits; the consoles that get this one as a suggestion see it;
  it may change
- `state`: `searching` or `open` (a public game)
- `playing`: whether the game has started
- `players`: 1 to 4, and `free`: room for 0 to 3 more
- `story`: 0 to 15
- `level`: 1 to 100
- `difficulty`: 0 to 2, where 0 is Low

All are required, nothing else is allowed, numbers are integers, and a message has at most 1024 bytes.
The tracker checks the port after the first entry, and after any entry that comes 29 seconds or more
after the last check. Only then it replies, as above:

```json
{ "address": "203.0.113.7", "direct": true }
```

Other entries get no reply and keep the last result. They may not change `port`: a new port has to
wait until 30 seconds after the last check. The console sends the text `ping` every 45 seconds and
gets `pong`.

To get suggestions, a console sends `{"find":0}` after its entry, at most once every 3 seconds. The
number is the step: how far the tracker looks.

| Step | Story difference | Level difference |
| ---- | ---------------- | ---------------- |
| 0    | none             | at most 20       |
| 1    | at most 1        | at most 30       |
| 2    | any              | any              |

The reply has at most 8 candidates, the best one first, or none:

```json
{
	"candidates": [
		{
			"host": "HOST_ID",
			"address": "203.0.113.7",
			"port": 7777,
			"key": "64 lowercase hex digits",
			"playing": true,
			"players": 2,
			"story": 4,
			"level": 27,
			"difficulty": 1
		}
	]
}
```

- A candidate has another `host` than the console that asks.
- It has room for all `players` of the console that asks.
- It is reachable: its last check was `direct`, or both have the same public IPv4 address. In the
  second case `address` is its `lan` address.
- If both are searching and each can reach the other, only one of them gets the other one, so they never choose each
  other. The one that is chosen hosts: the console that is not on Low, else the one with the smaller `story`, else the one with
  the smaller `host` (compared by character code).
- A game on Low is only suggested to a console on Low, at every step.
- Order: started games, then the smaller story difference, the same difficulty, the smaller level
  difference, the same country (as Cloudflare sees it), then random.

Other consoles see the `host`, so it does not belong to the first one that uses it: entries with the
same `host` and different `owner` exist side by side, and a reply may contain several of them.

| Close code | Meaning                                                                                  |
| ---------- | ---------------------------------------------------------------------------------------- |
| 4000       | Replaced by a new connection with the same `host` and `owner`                            |
| 4009       | Changed `owner`                                                                          |
| 4400       | Invalid message, changed `host`, `find` too early or too often, or a new `port` too soon |
| 4408       | No entry within 10 seconds, or no ping or message for 120 seconds                        |

Refused before the upgrade: the same errors as for a host. The limits are 8 connections per address
and 1024 connections, for each protocol version. A connection that is about to be replaced counts
until the new one has sent its entry.

## Rate limits

Each network (IPv4 /24, IPv6 /56) may make about 30 lookups and calls together per minute, and 30
connections per minute for hosts, guests and matchmaking together.
