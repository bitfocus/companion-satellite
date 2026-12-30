## Companion Satellite

[![License](https://img.shields.io/github/license/bitfocus/companion-satellite)](https://github.com/bitfocus/companion-satellite/blob/main/LICENSE)
[![Version](https://img.shields.io/github/v/release/bitfocus/companion-satellite)](https://github.com/bitfocus/companion-satellite/releases)
📋 [View Changelog](CHANGELOG.md)

A small application to allow for connecting Elgato Stream Deck and other supprted surface types to [Bitfocus Companion](https://github.com/bitfocus/companion) over a network.

Companion 3.4.0 and newer are supported

Each surface will appear in companion as its own 'satellite' surface, and can be configured as if they are local.

Note: This connects over the satellite surface api which uses port TCP 16622.

[![Satellite Getting Started](http://img.youtube.com/vi/eNnUxRl4yP4/0.jpg)](http://www.youtube.com/watch?v=eNnUxRl4yP4 'Remote Stream Deck control with Companion Satellite')

## Getting started

You can find installers on the [Bitfocus website](https://user.bitfocus.io/download)

### Raspberry Pi

A prebuilt image is available on the [Bitfocus website](https://user.bitfocus.io/download).

After writing the image to an sd card, edit the satellite-config file in the boot partition to point to your companion instance. Configuration can also be done through the web interface, running on port 9999.  
If mdns works on your network, Companion will discover your Satellite, and will offer to configure it for you.

### Desktop

This application can be built with electron to provide a minimal ui and to allow for minimising to the system tray.
You can right click the tray icon to:

- Set the ip address of the companion instance to connect to
- Force a manual scan for surfaces. This is done automatically when a new surface is detected, but it can sometimes miss some

To manually build the latest version for your machine:

- `yarn install`
- `yarn dist`
- Locate the output under `electron-output/`

### Manual Headless / Raspberry pi

We only support x64 and arm64 Linux distributions. We recommend something debian based, but it should be possible to use on other distros with some additional work.

If using a Raspberry Pi, we require the 64bit 'Raspberry Pi OS Lite' images.  
If using a different brand SBC, we recommend running [Armbian](https://www.armbian.com/) specifically the minimal debian images, as this provides a minimal and consistent debian environment and are typically more up to date then the manufacturer images.

It can be built and run as a systemd service on a pi or other linux machine

No images are provided for this, but the process has been written to be a single script.

Switch to the root user, if required:

```
sudo -i
```

As root, run the following:

```
curl https://raw.githubusercontent.com/bitfocus/companion-satellite/main/pi-image/install.sh | bash
```

Note: This script will create a new user called `satellite`, which Satellite will be run as and will own the configuration.

After this, you can use `sudo satellite-update` to change the version it has installed.  
Optionally, you can supply an argument to this updater to specify the new version to install. This should be either `beta` or `stable`.

## Configuration

Once installation is complete, configure your Companion Satellite installation using the web UI at `http://Satellite-IP:9999`

For details of configuration options, see `https://companion.free/satellite/`

## Development

NodeJS 24 is required

### Headless

1. Install the dependencies `yarn install`
1. Run it `yarn dev` substituting in your companion instance ip address
1. In another terminal run `yarn dev:webui` to serve the web interface
1. Access the web interface at http://127.0.0.1:5173

### Electron

1. Install the dependencies `yarn install`
1. In one terminal run `yarn dev:webui` to serve the web interface
1. Run it `yarn dev:electron`

You can package for electron with `yarn dist`.  
Building for another platform has not been tested.

### REST API

The default rest port is 9999

- a GET request to `http://Satellite-IP:9999/api/host` will return the current target ip in plain text
- a GET request to `http://Satellite-IP:9999/api/port` will return the current target port in plain text
- a GET request to `http://Satellite-IP:9999/api/config` will return the current target port and ip as json

- a POST request to `http://Satellite-IP:9999/api/host` with json body `{"host": "newhostip"}` or plain text `newhostip` will connect the satellite to that ip or hostname
- a POST request to `http://Satellite-IP:9999/api/port` with `{"port": 16622}` or plain text `16622` will connect the satellite to that port
- a POST request to `http://Satellite-IP:9999/api/config` with `{"host": "newhostip", "port": 16622}` will connect the satellite to that ip/hostname and port
- a GET request to `http://Satellite-IP:9999/api/status` will return the connection status as json, including its encryption (see `encryption` in `openapi.yaml`)

The full api is described in [openapi.yaml](./openapi.yaml).

### Logins

By default the web UI and REST API need no login. Adding an account on the Accounts tab turns on the login for both.
The desktop app's own window never needs one.

- **Admin** accounts can change anything. **Read-only** accounts can only look, and are refused anything else with a
  403 and code `ADMIN_REQUIRED`.
- To use the API with a login, send `{"username": "...", "password": "..."}` to `POST /api/auth/login`. It returns a
  `token`, which goes in an `Authorization: Bearer <token>` header on the other requests. A missing, invalid or expired
  token is refused with a 401. Tokens last 30 days, or less if `ttlSeconds` is given, and end with
  `POST /api/auth/logout`, when Satellite restarts, or when the account's password or role changes.
- `GET /api/auth/status` needs no login, and says whether one is needed, and who the token sent with it is for.

The headless version can also be started with `--auth-file <path>` (or the `SATELLITE_AUTH_FILE` environment
variable), a json file of accounts which can't be changed from the UI:

```json
{
	"accounts": [
		{ "username": "ops", "passwordHash": "scrypt$32768$8$1$...", "role": "admin" },
		{ "username": "monitoring", "passwordHash": "scrypt$32768$8$1$...", "role": "readonly" }
	]
}
```

Make a `passwordHash` with `node satellite/dist/hash-password.js`. A plaintext `password` also works, but logs a
warning. Satellite refuses to start if the file is invalid, rather than starting without a login.

If you lose the password on a Raspberry Pi, set `ADMIN_PASSWORD` (and optionally `ADMIN_USERNAME`, which defaults to
`admin`) in the satellite-config file in the boot partition, and restart. Elsewhere, remove `authAccounts` from the
config file while Satellite is stopped, which turns the login off when there is no auth file. For an account in the
auth file, replace its `passwordHash` with a new one from `hash-password.js`, and restart Satellite. The auth file also
wins over the config for an account of the same name, so `ADMIN_PASSWORD` can't reset one of those.

### Encryption

With a Companion supporting Satellite API 1.18.0 or later, the connection to Companion is encrypted whenever Companion offers it, using
the Noise protocol. Each Satellite installation has its own key, generated on first start, which identifies it to
Companion. Its fingerprint is shown on the Security tab of the web UI and in the startup log. With Satellite API 1.18.0, Satellite also tells
Companion its Installation Name and version, so that it can be recognised when approving it. The version is `dev` when
not an official build.

- **Require Encryption** (`encryptionRequired`) refuses to connect unencrypted, so a Companion without encryption
  support can't be used.
- **Pin Companion Key** (`pinServerKeyOnFirstUse`) remembers each Companion's key on the first approved encrypted
  connection to it, and refuses a different key after that.
- **Pinned Fingerprint** (`pinnedServerFingerprint`) is the fingerprint Companion's key must have, for the configured
  address. Pins are kept per full address (eg `tcp://companion.local:16622`, or `ws://proxy/companion-a`), so several
  Companions on one host or behind one proxy each have their own. They are listed under Trusted Companions in the web
  UI, and by `GET /api/trusted-servers`, and can be forgotten there or with `DELETE /api/trusted-servers?address=...`.

These are off by default for now, so existing setups keep working.

When Companion adopts a Satellite it found over mDNS, it can set all of this up in one request, such as
`{"host": "companion.local", "port": 16622, "encryptionRequired": true, "pinnedServerFingerprint": "3F:9A:..."}` to
`/api/config`. The pin applies to the address sent with it. Fields Satellite doesn't know are refused with a 400, and
none of the request is saved (v3.10 and earlier ignore them instead, and save the rest), so Companion should only send
these to a Satellite which supports encryption. The mDNS announcement includes `publicKey` (the Satellite's
Curve25519 public key, as hex) in its TXT record, which says it supports encryption, and lets Companion approve the key
before the Satellite first connects. The supported protocols are agreed when connecting, and are listed in
`/api/status`.
