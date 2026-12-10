<p align="center">
  <a href="https://github.com/homebridge/homebridge"><img src="https://raw.githubusercontent.com/homebridge/branding/latest/logos/homebridge-color-round-stylized.png" width="150" alt="Homebridge"></a>
</p>

# Anker Prime

[![npm](https://badgen.net/npm/v/@allenveach/homebridge-anker-prime)](https://www.npmjs.com/package/@allenveach/homebridge-anker-prime)
[![npm](https://badgen.net/npm/dt/@allenveach/homebridge-anker-prime)](https://www.npmjs.com/package/@allenveach/homebridge-anker-prime)

Homebridge plugin for the Anker Prime Charging Station. USB-C and AC ports show up as outlets. USB-A ports have no switch, so they are not listed.

## Installation

Search for **Anker Prime** on the Homebridge Plugins page, or:

```sh
npm install -g @allenveach/homebridge-anker-prime
```

Node 18.20 or newer. Homebridge 1.8 or 2.

## Configuration

Add this to the `platforms` array in `config.json`, or use the plugin settings screen.

```json
{
  "platforms": [
    {
      "platform": "AnkerPrime",
      "name": "Anker Prime",
      "email": "you@example.com",
      "password": "your-password",
      "country": "US"
    }
  ]
}
```

`country` must match the Anker account. `US`, `CA`, and `AU` use the US cloud. `UK` and `DE` use the EU cloud.

### Optional

| Setting | Default | Description |
| --- | --- | --- |
| `stripName` | `Prime Station` | Name of the strip in the Home app |
| `timezone` | `America/Los_Angeles` | Timezone sent with sign-in |
| `serial` | | Devices to show. Leave empty to show every Prime on the account. |
| `pollInterval` | `45` | Status refresh, in seconds (15–300) |

Leave `serial` empty to show every device on the account. Set a list to show only those serials:

```json
"serial": ["AP1234567890", "AP0987654321"]
```
