# Instalador de macOS

Stemista se instala con un solo `.pkg`: el VST3, el AU, el Standalone, el bridge de Ableton y el motor. En un Mac limpio con Live 12, nadie ejecuta ni copia un script a mano: el instalador monta también el entorno de Python del motor y escribe `engine.json`. El único paso manual es elegir StemistaBridge como Control Surface en Live, y el instalador lo explica en su última pantalla. Esta guía cuenta cómo se genera, qué deja en cada sitio, qué pasa sin internet y lo que falta para distribuirlo en público.

## Generar el instalador

Necesitas las Command Line Tools de Xcode (`pkgbuild`, `productbuild`, `lipo`, `codesign` y `clang++`), Node, Python 3, uv, CMake e internet (la primera vez descarga uv y los paquetes de la UI).

```sh
npm run installer
```

El comando sale con un código distinto de 0 en cuanto falla un paso. Hace esto, en orden:

1. Comprueba que la versión de `package.json` coincide con `project(Stemista VERSION …)` de `plugin/CMakeLists.txt`. Para subir de versión, cambia las dos.
2. Pasa `npm run bridge:test` y `npm run installer:test`.
3. Compila la UI y el plugin universal (arm64 y x86_64, macOS 11 o posterior) con `build-plugin.mjs --universal --ui`. El build universal va a `plugin/build-universal/` y no toca el de desarrollo de `plugin/build/`.
4. Comprueba que los tres bundles llevan `ui/dist` y no la página de relleno.
5. Descarga uv 0.10.10 para arm64 y x86_64 desde su release de GitHub, comprueba el sha256 de cada uno contra el fijado en `plugin/installer/uv.mjs` y los une en un binario universal. Lo guarda en `plugin/build-universal/downloads/`, fuera de git, así que el siguiente build no descarga nada.
6. Prepara el motor: copia `engine/` sin `.venv`, `e2e/out`, cachés ni el `stemista-render` de desarrollo, compila `stemista-render` universal y pone uv en `bin/` con sus licencias (`plugin/installer/engine.mjs`).
7. Crea un paquete por componente con `pkgbuild` y los une con `productbuild`.
8. Expande el `.pkg` y lo revisa con `plugin/installer/verify-pkg.mjs`. Si una comprobación falla, borra el `.pkg`.

El resultado es `dist/Stemista-<versión>-macOS.pkg`, de unos 61 MB. Los bundles y los binarios del motor van firmados ad-hoc y el `.pkg` va sin firmar, y el comando lo dice al empezar con una línea `Unsigned build`. Al terminar imprime el paso que queda en Live. Con las variables de [Firmar y notarizar para distribuir](#firmar-y-notarizar-para-distribuir), el comando además firma, notariza y grapa el `.pkg`.

**Los agentes nunca ejecutan el `.pkg`.** Instala en `/Library`, en el `~/Library` del usuario y en su User Library de Live, así que solo lo abre el usuario, en su Mac, cuando quiere instalar Stemista. Las pruebas del instalador corren sobre homes falsos (`npm run installer:test`).

Para revisar otra vez un `.pkg` ya generado:

```sh
node plugin/installer/verify-pkg.mjs dist/Stemista-0.1.0-macOS.pkg --keep
```

`verify-pkg.mjs` comprueba, sin instalar nada:

- Que cada binario tiene las dos arquitecturas y que `codesign --verify --deep --strict` pasa en los tres bundles.
- Que cada bundle lleva la UI compilada en `webapp/index.html` y el build de este checkout (lo siguiente), y que su `preinstall` borra el bundle anterior por su nombre.
- Que el bridge va en su payload, sin `__pycache__`, con el `BRIDGE_VERSION` de `plugin/bridge/StemistaBridge/__init__.py`. Ese tiene que ser el `BRIDGE_VERSION` de `shared/contract.ts`, el más viejo con el que funciona el motor, o un parche posterior: "0.1.1" sobre "0.1.0", nunca "0.2.0" ni "0.0.9".
- Que el payload del motor lleva su código y el `uv.lock` de este checkout, sin entorno, salidas ni cachés, y que su `pyproject.toml` pide `imageio-ffmpeg` y el extra `deno` de yt-dlp.
- Que `stemista-render` es universal y arranca, y que uv es universal, dice la versión fijada y lleva sus licencias.
- Que cada script pasa `sh -n` o `bash -n`.

También ejecuta `installer -pkginfo` e `installer -dominfo`. Con `--keep` deja la copia expandida en `$TMPDIR`. Con `--signed` añade las comprobaciones de un `.pkg` notarizado, que se describen en [El comando](#el-comando).

Los `._*` que lista el Bom de cada paquete son el atributo `com.apple.provenance` que macOS pone a los ficheros que se crean en el Mac del build, y que `xattr -c` no puede quitar. Installer los devuelve como atributos, no como ficheros: `pkgutil --expand-full` deja los 81 ficheros del motor (77 de git, uv, `stemista-render` y dos licencias) y ningún `._`.

### Qué build es

Cada build dice cuál es: la versión, el número de build y el commit corto, `0.1.0 (37) · 518a6ce`. El plugin lo enseña en la cabecera y lo escribe en la primera línea de `~/Library/Logs/Stemista/stemista.log`.

- **El número** es el número de commits hasta el commit compilado (`git rev-list --count`). Solo crece a lo largo de `main`, así que cada build nuevo de `main` es más nuevo para macOS. Es el `CFBundleVersion` de los tres bundles y la cuarta cifra de la versión de cada paquete del `.pkg` (`0.1.0.37`), así que `pkgutil --pkg-info com.stepista.stemista.pkg.app` dice qué build está instalado.
- **El commit** lleva `-dirty` si el checkout tenía cambios sin commit al compilar. Va en la clave `StemistaCommit` del `Info.plist` de cada bundle y en el código que se lo pasa a la página.
- **La versión** sigue siendo la de `package.json` y `project(Stemista VERSION …)`. Es también el código de versión del AU, `major << 16 | minor << 8 | patch`, por eso el número de build no entra en ella.

`verify-pkg.mjs` comprueba sobre el `.pkg` que los tres bundles dicen el build de este checkout, que cada arquitectura del ejecutable lleva su commit y que el número es el de commits hasta ese commit. Por eso revisa el `.pkg` que este checkout acaba de generar: sobre uno de otro commit falla y dice cuál es.

Las fuentes están en `plugin/installer/`:

| Fichero | Qué es |
|---|---|
| `build-installer.mjs` | El comando `npm run installer`. Genera `distribution.xml` |
| `components.mjs` | Los cinco componentes: título, descripción, origen y destino |
| `engine.mjs` | Prepara el payload del motor y compila `stemista-render` universal |
| `uv.mjs` | La versión de uv, el sha256 de cada build, la descarga y el binario universal |
| `verify-pkg.mjs` | Las comprobaciones sobre el `.pkg` terminado |
| `macho.mjs` | Encuentra los binarios Mach-O, para firmarlos y para revisarlos |
| `scripts/` | Los `preinstall` y `postinstall` de cada componente y sus ayudantes `.sh` |
| `resources/` | Los textos de bienvenida, léeme y conclusión, en inglés, con `{name}` por el nombre de `shared/product.json` |
| `licenses/` | Las licencias de uv (MIT y Apache 2.0), que viajan junto a su binario |
| `tests/test-scripts.sh` | Los tests de los scripts sobre homes falsos (`npm run installer:test`) |

## Qué instala y dónde

El instalador muestra cinco opciones y todas vienen marcadas. Instala para el Mac y pide la contraseña de administrador; el entorno del motor y el bridge en la User Library van para el usuario que tiene la sesión abierta.

| Componente | Destino | Antes de instalar borra |
|---|---|---|
| VST3 | `/Library/Audio/Plug-Ins/VST3/Stemista.vst3` | La versión anterior y `~/Library/Audio/Plug-Ins/VST3/Stemista.vst3` |
| AU | `/Library/Audio/Plug-Ins/Components/Stemista.component` | La versión anterior y `~/Library/Audio/Plug-Ins/Components/Stemista.component` |
| Standalone | `/Applications/Stemista.app` | La versión anterior y `~/Applications/Stemista.app` |
| Ableton bridge | `/Library/Application Support/Stemista/StemistaBridge/` y una copia en `<User Library>/Remote Scripts/StemistaBridge/` | La versión anterior en `/Library/Application Support` |
| Motor | `/Library/Application Support/Stemista/engine/`, y su entorno en `~/Library/Application Support/Stemista/engine-venv` | El motor anterior en `/Library/Application Support`. El entorno se queda y se actualiza |

Installer superpone los ficheros nuevos sobre los viejos sin borrar nada. Un fichero que sobra dentro de un bundle rompe el sello de su firma, como pasó en Stepista (auditoría D5-9), y un módulo que sobra en el motor seguiría cargándose. Por eso cada `preinstall` borra lo anterior. También borra la copia que un desarrollador tenga en su propio `~/Library`, para que el DAW no liste Stemista dos veces.

Después del AU, el `postinstall` cierra `AudioComponentRegistrar` para que los hosts vean el componente nuevo sin reiniciar. Los tres bundles comparten el identificador `com.stepista.stemista`, y el instalador los marca como no reubicables para que Installer no escriba uno encima de otra copia con el mismo identificador.

### Cómo se monta el motor

El `postinstall` del motor ejecuta `scripts/install-engine.sh <home> <usuario>` con el usuario de la consola (`stat -f%Su /dev/console`) y su home según `dscl`. Todo lo hace como ese usuario (`sudo -u`), con un entorno limpio y solo `PATH=/usr/bin:/bin:/usr/sbin:/sbin`:

1. Comprueba que el Mac puede con el motor: torch solo publica ruedas para Apple silicon desde macOS 14, y essentia para Apple silicon desde macOS 15. En un Mac Intel o con macOS anterior a 15 no descarga nada y deja el motivo en `engine.json` (lo siguiente).
2. Con el uv del payload, `uv sync --project "/Library/Application Support/Stemista/engine" --frozen --no-dev --python 3.12` crea el entorno en `~/Library/Application Support/Stemista/engine-venv`, exactamente con el `uv.lock` del build. El Python 3.12 lo gestiona uv y vive en `~/Library/Application Support/Stemista/python`. Las descargas se guardan en `~/Library/Caches/Stemista/uv`. Son unos 460 MB de ruedas, y el entorno ocupa 1,4 GB.
3. El motor se instala editable: corre desde `/Library/Application Support/Stemista/engine`, donde `tool.py` encuentra `tools/render/build/stemista-render`. El payload es de root y la instalación no escribe en él (lo comprueba el e2e de abajo).
4. Comprueba que el motor importa (`stemista_engine.server`, `imageio_ffmpeg` y `deno`) y ejecuta `python -m stemista_engine.launch install`, que escribe `~/Library/Application Support/Stemista/engine.json` como en un checkout: el Python del entorno, `-m stemista_engine` y el puerto 9882.
5. Para un motor que siga corriendo desde ese mismo entorno, para que el plugin arranque el nuevo. Un motor de desarrollo (`uv run` en un checkout) no se toca.

Un Mac nuevo no tiene Homebrew, así que el motor trae lo que antes buscaba ahí: ffmpeg con `imageio-ffmpeg` (un ffmpeg 9.0 compilado con GPL, que el motor ejecuta como programa aparte) y deno con el extra `deno` de yt-dlp, para los retos de JavaScript de YouTube. El motor los usa después del `PATH` y de Homebrew, así que en un Mac de desarrollo nada cambia. Los modelos de separación y de beats se siguen descargando con el primer trabajo.

El script escribe en `/var/log/install.log` y en `~/Library/Logs/Stemista/install.log`, que también recoge la salida de uv:

```sh
grep "Stemista" /var/log/install.log
cat ~/Library/Logs/Stemista/install.log
```

### Sin internet, o en un Mac que no puede

La instalación termina igual: el `postinstall` del motor siempre sale con 0. Si no se puede montar el motor (uv no descarga en unos segundos sin red, un Mac Intel, macOS anterior a 15), `engine.json` queda con un solo campo, `error`, que dice por qué y qué hacer. Por ejemplo:

```json
{"error": "Stemista's engine is not installed: the installer could not download its Python packages (about 460 MB). Connect this Mac to the internet and run the Stemista installer again. Details: ~/Library/Logs/Stemista/install.log"}
```

El plugin lo lee antes de intentar arrancar nada (`readConfig` en `plugin/src/engine/EngineClient.cpp`) y devuelve ese texto en el comando `engine` al momento, sin esperar. La UI pone ENGINE OFF en la cabecera, con el texto en el tooltip. Si falta `engine.json`, o su Python ya no existe, el mensaje pide volver a ejecutar el instalador con el Mac conectado.

Una reinstalación sin red sobre un motor que ya funcionaba no lo rompe: si el `engine.json` de antes apunta a un Python que existe, se queda como estaba.

### Cómo llega el bridge a Live

El `postinstall` del bridge ejecuta `scripts/install-bridge.sh <home> <usuario>`, igual que el motor. Si no hay nadie con la sesión abierta, no copia nada y la instalación sigue. El script hace esto:

1. Lee la User Library de cada `~/Library/Preferences/Ableton/Live */Library.cfg`, de los campos `ProjectPath` y `ProjectName` de `UserLibrary/LibraryProject`.
2. Quita las repetidas. Salta una User Library cuya carpeta `ProjectPath` no existe, como un disco desconectado.
3. Si no hay ningún `Library.cfg`, usa `~/Music/Ableton/User Library`.
4. En cada User Library copia el bridge, sin `__pycache__`, a una carpeta temporal dentro de `Remote Scripts/` y la pone en su sitio con un rename. Una copia anterior se borra entera.
5. Da al usuario la copia y las carpetas que crea, con `chown -R <usuario>:staff`.

Ejecutarlo dos veces deja el mismo árbol. Es la carpeta que recomienda la KB de Ableton desde Live 10.1.13, y sigue cargando después de actualizar Live.

## Activar el bridge en Live

Este paso se hace una sola vez, después de instalar:

1. Cierra Live y vuelve a abrirlo.
2. Abre **Settings › Link, Tempo & MIDI**.
3. En un hueco libre de **Control Surface**, elige **StemistaBridge**.
4. Deja **Input** y **Output** en **None**.

El instalador no puede hacerlo por ti. Live guarda esa elección en `Preferences.cfg`, un binario sin formato documentado, y editarlo puede corromper las preferencias. El bridge convive con otros control surfaces, como Push o AbletonMCP, y con otros bridges en los puertos 9878 a 9880: el de Stemista escucha en el 9881.

Si la cabecera del plugin dice que el bridge falta, busca `StemistaBridge` en el `Log.txt` de `~/Library/Preferences/Ableton/Live <versión>/`.

## Desinstalar

Borra estos elementos:

- `/Library/Audio/Plug-Ins/VST3/Stemista.vst3`
- `/Library/Audio/Plug-Ins/Components/Stemista.component`
- `/Applications/Stemista.app`
- `/Library/Application Support/Stemista`
- `~/Library/Application Support/Stemista` (el entorno del motor, sus ajustes, `engine.json` y los modelos)
- `~/Library/Caches/Stemista` y `~/Library/Logs/Stemista`
- `Remote Scripts/StemistaBridge` en tu User Library de Ableton

Las canciones y los stems se quedan en `~/Music/Stemista`.

## Tests

```sh
npm run installer:test
```

`plugin/installer/tests/test-scripts.sh` prueba los scripts contra homes y volúmenes falsos en `$TMPDIR`, sin tocar el home real, `/Library` ni una User Library de verdad (47 comprobaciones; 52 con el e2e):

- `install-bridge.sh`: dos Lives con User Libraries distintas, una ruta con espacios, un disco desconectado, sin preferencias, una copia vieja con ficheros de más, el `__pycache__` del payload y una segunda ejecución que deja el mismo árbol.
- `install-engine.sh` con uv falsos: los argumentos y el entorno que recibe uv (y que no recibe nada del de Installer), el `engine.json` que queda, el log, sin internet (el `error`, y que un motor que ya funcionaba se queda), de nuevo con internet, un Mac Intel y macOS 13 y 14 (uv no se ejecuta), sin payload, y que para un motor de su entorno sin tocar otro proceso con el mismo nombre.
- `remove-previous.sh`: borra las dos copias, deja las vecinas y no falla si no hay nada.

Con `STEMISTA_ENGINE_E2E=1` añade una ejecución con el uv de verdad sobre una copia del motor de solo lectura: monta el entorno en un home falso (reutiliza la caché de uv del desarrollador, `~/.cache/uv`), comprueba que el motor encuentra su propio ffmpeg, lo arranca en un puerto libre y espera a que `/health` responda, y comprueba que no escribió nada en el payload. Con la caché caliente tarda unos 5 segundos.

## Firmar y notarizar para distribuir

Sin firma, el `.pkg` sirve en este Mac. En otro Mac, Gatekeeper bloquea un `.pkg` sin firmar descargado de internet. El usuario tiene que permitirlo después del primer intento, en **Ajustes del Sistema › Privacidad y seguridad › Abrir igualmente**. Un `.pkg` firmado con Developer ID, notarizado y con el ticket grapado se instala sin avisos.

### Lo que haces una vez

1. Inscríbete en el Apple Developer Program, en developer.apple.com/programs, con tu Apple ID.
2. Abre **Xcode › Settings › Accounts** y añade tu Apple ID.
3. Elige tu equipo y pulsa **Manage Certificates**. Con **+**, crea un **Developer ID Application** y después un **Developer ID Installer**.
4. Comprueba que están y copia sus nombres:

   ```sh
   security find-identity -v | grep "Developer ID"
   ```

5. Crea una contraseña específica de app en account.apple.com y guárdala en el llavero, para `notarytool`:

   ```sh
   xcrun notarytool store-credentials stemista-notary --apple-id <apple-id> --team-id <TEAMID> --password <contraseña-de-app>
   ```

6. Añade estas tres líneas a `~/.zprofile` y abre un terminal nuevo:

   ```sh
   export STEMISTA_SIGN_APP="Developer ID Application: <Nombre> (<TEAMID>)"
   export STEMISTA_SIGN_INSTALLER="Developer ID Installer: <Nombre> (<TEAMID>)"
   export STEMISTA_NOTARY_PROFILE=stemista-notary
   ```

### El comando

```sh
npm run installer
```

Con las tres variables, el comando hace lo mismo que sin ellas y además esto:

1. Firma cada bundle de dentro afuera, y uv y `stemista-render` en el payload del motor, con `codesign --options runtime --timestamp`. La notarización rechaza un `.pkg` con un binario sin firmar dentro.
2. Firma el `.pkg` con `productbuild --sign … --timestamp`.
3. Lo revisa con `verify-pkg.mjs`.
4. Lo sube con `xcrun notarytool submit --wait`. Si Apple no lo acepta, el comando para, deja el `.pkg` firmado y sin notarizar, e imprime el `xcrun notarytool log` que explica el motivo.
5. Le grapa el ticket con `xcrun stapler staple`.
6. Lo revisa con `verify-pkg.mjs --signed`: firma Developer ID con hardened runtime y sello de tiempo en cada bundle y en cada binario del motor, el `.pkg` firmado por un Developer ID Installer, el ticket grapado y `spctl --assess` aceptando el `.pkg` y cada bundle. Si una comprobación falla, borra el `.pkg`.

Si pones una o dos de las tres variables, el comando para antes de compilar.

El Python, las ruedas, ffmpeg y deno que uv descarga en el `postinstall` no van dentro del `.pkg`, así que no pasan por la notarización. uv los descarga como proceso de línea de comandos, sin el atributo de cuarentena, y Gatekeeper no los bloquea.

### Por qué no hay entitlements

Con el hardened runtime, un ejecutable necesita un entitlement para cada excepción que use. Stemista no usa ninguna:

- El plugin solo tiene una salida estéreo, sin bus de entrada, así que el Standalone nunca abre el micrófono.
- El WebView es un WKWebView: WebKit ejecuta el JavaScript en sus propios procesos, firmados por Apple.
- El VST3 y el AU cargan dentro del proceso del DAW, que aplica sus propios entitlements.
- uv y `stemista-render` son programas de línea de comandos sin excepciones: no cargan código sin firmar en su propio proceso. El Python del motor lo ejecuta uv como otro proceso.
