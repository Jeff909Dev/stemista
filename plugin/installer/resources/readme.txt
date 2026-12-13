{name} for macOS. The plug-in runs on macOS 11 or later, on Apple silicon and Intel Macs. The engine, which downloads and splits the songs, needs Apple silicon and macOS 15 or later.

WHICH FORMAT SHOULD I USE?

• Ableton Live: VST3 (or the Audio Unit)
• Logic Pro and GarageBand: Audio Unit
• No DAW: the Standalone app

After installing, rescan plug-ins in your DAW if it was open.

THE ENGINE

The engine runs on this Mac, in the background, and the plug-in starts it when it needs it. During the installation it sets up its Python environment with uv: about 460 MB downloaded, 1.4 GB on disk, in ~/Library/Application Support/{name}. The first song you split also downloads the separation and beat models.

If this Mac was offline during the installation, the plug-in says so in its header (ENGINE OFF): connect to the internet and run this installer again.

UPGRADING

The previous {name} is removed before the new one is installed, so two versions never mix. Copies in your own Library (~/Library/Audio/Plug-Ins and ~/Applications) are removed too, so your DAW lists {name} only once. A running engine is stopped, and the plug-in starts the new one.

THE ABLETON BRIDGE

The bridge is a control surface (a Remote Script) that lets {name} create tracks and clips in Ableton Live when you press SEND TO LIVE. It never changes your Live set on its own.

The installer copies it into "Remote Scripts" inside the User Library of every Live version you have opened, as Live's Settings › Library names it. If you have never opened Live, it goes to ~/Music/Ableton/User Library. That folder survives Live updates.

Live needs one setting, once, after the installation. The last step of this installer explains it.

UNINSTALLING

Delete these items:

• /Library/Audio/Plug-Ins/VST3/{name}.vst3
• /Library/Audio/Plug-Ins/Components/{name}.component
• /Applications/{name}.app
• /Library/Application Support/{name}
• ~/Library/Application Support/{name} (the engine's environment, its settings and models)
• Remote Scripts/StemistaBridge in your Ableton User Library

Your songs and stems stay in ~/Music/{name}.
