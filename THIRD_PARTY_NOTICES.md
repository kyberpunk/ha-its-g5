# Third-party notices

The original ITS-G5 Explorer code is licensed under the [MIT License](LICENSE). Dependencies retain their own licenses.

- Leaflet 1.9.4 is bundled in the installed panel under the BSD 2-Clause License. The bundle includes its styles and image assets. [Leaflet license](custom_components/its_g5/third_party/Leaflet-LICENSE.txt) · [Leaflet project](https://leafletjs.com/)
- Runtime ASN.1 dissection uses pycrate 0.8.1, distributed separately under its declared LGPL-2.1-or-later terms. Home Assistant installs it as a dependency. See [pycrate 0.8.1](https://pypi.org/project/pycrate/0.8.1/).
- The integration uses Home Assistant Core’s MQTT, notifications and frontend APIs. See [Home Assistant Core’s Apache-2.0 license](https://github.com/home-assistant/core/blob/2026.12.4/LICENSE.md).
- esbuild (MIT) and TypeScript (Apache-2.0) are development tools. Playwright (Apache-2.0) and Paho MQTT (EPL-2.0 or BSD-3-Clause) are used for tests and lab tooling. The shipped panel is built from this repository’s frontend source.
- The repository fixtures are synthetic and generated from source.
- Optional map tiles come from the configured provider and require its attribution.
- The map screenshots use OpenStreetMap data under the Open Database License. [OpenStreetMap copyright and license](https://www.openstreetmap.org/copyright).
