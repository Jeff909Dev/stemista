cmake_minimum_required(VERSION 3.22)
project(Stemista VERSION 0.3.0 LANGUAGES C CXX)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

# The product's visible name lives in shared/product.json: the bundles, the plugin's name in a host
# and the tests take it from there, and a change there reconfigures. Internal ids never change, so
# saved sets keep loading: the Stemista target, Stpa / Stms, com.stepista.stemista, st_.
set(STEMISTA_PRODUCT_JSON "${CMAKE_CURRENT_SOURCE_DIR}/../shared/product.json")
set_property(DIRECTORY APPEND PROPERTY CMAKE_CONFIGURE_DEPENDS "${STEMISTA_PRODUCT_JSON}")
file(READ "${STEMISTA_PRODUCT_JSON}" STEMISTA_PRODUCT)
string(JSON STEMISTA_NAME GET "${STEMISTA_PRODUCT}" name)
if(NOT STEMISTA_NAME MATCHES "^[A-Za-z0-9][A-Za-z0-9 .-]*$")
    message(FATAL_ERROR "shared/product.json: \"${STEMISTA_NAME}\" may only use letters, digits, spaces, dots and hyphens")
endif()

if(APPLE)
    enable_language(OBJC OBJCXX)
    # Native arch by default (fast local builds); STEMISTA_UNIVERSAL=ON for arm64 + x86_64.
    option(STEMISTA_UNIVERSAL "Build a universal binary" OFF)
    if(STEMISTA_UNIVERSAL)
        set(CMAKE_OSX_ARCHITECTURES "arm64;x86_64" CACHE STRING "" FORCE)
    endif()
    set(CMAKE_OSX_DEPLOYMENT_TARGET "11.0" CACHE STRING "" FORCE)
endif()

if(MSVC)
    # The static C runtime: the plugin needs no Visual C++ redistributable on the user's PC. The
    # sources are UTF-8, and so are their strings in the binaries.
    set(CMAKE_MSVC_RUNTIME_LIBRARY "MultiThreaded$<$<CONFIG:Debug>:Debug>")
    add_compile_options(/utf-8)
endif()

if(NOT EXISTS "${CMAKE_CURRENT_SOURCE_DIR}/JUCE/CMakeLists.txt")
    message(FATAL_ERROR "plugin/JUCE is missing. Run 'node plugin/scripts/setup-juce.mjs' first.")
endif()
add_subdirectory(JUCE)

# The two Geist weights the native drag strip paints with (JUCE cannot load woff2).
juce_add_binary_data(StemistaData SOURCES
    third_party/geist/Geist-SemiBold.ttf
    third_party/geist/GeistMono-Medium.ttf)
set_target_properties(StemistaData PROPERTIES POSITION_INDEPENDENT_CODE ON)

# Shared by the plugin and the test binary, compiled into each.
set(STEMISTA_CORE_SOURCES
    src/bridge/Contract.cpp
    src/engine/Http.cpp
    src/engine/EngineClient.cpp
    src/audio/AudioFile.cpp
    src/audio/Resampler.cpp
    src/audio/StemPlayer.cpp
    src/audio/RenderLoader.cpp
)

set(STEMISTA_JUCE_DEFINES
    JUCE_USE_CURL=0
    JUCE_VST3_CAN_REPLACE_VST2=0
    JUCE_DISPLAY_SPLASH_SCREEN=0
    STEMISTA_NAME="${STEMISTA_NAME}"
)

# Listed after JUCE's warning flags so it wins: the tests compare floats exactly on purpose.
add_library(stemista_warnings INTERFACE)
if(NOT MSVC)
    target_compile_options(stemista_warnings INTERFACE -Wno-float-equal)
endif()

# What the editor needs from the OS (src/plugin/PlatformSupport.h).
if(APPLE)
    set(STEMISTA_PLATFORM_SOURCES src/plugin/MacSupport.mm)
    set(STEMISTA_FORMATS VST3 AU Standalone)
elseif(WIN32)
    set(STEMISTA_PLATFORM_SOURCES src/plugin/WinSupport.cpp)
    set(STEMISTA_FORMATS VST3 Standalone)
else()
    message(FATAL_ERROR "Stemista builds on macOS and Windows")
endif()

# ==============================================================================
# The build id: scripts/build-plugin.mjs passes, on every build, the number of commits up to the
# one it builds and that commit's short hash (with -dirty when the checkout has changes). The number
# is each bundle's CFBundleVersion, so a later build is a newer one for macOS. VERSION stays the
# marketing version and the AU version code, whose three parts must each stay under 256.
set(STEMISTA_BUILD_NUMBER "0" CACHE STRING "Commits up to the commit built")
set(STEMISTA_COMMIT "unknown" CACHE STRING "Short hash of the commit built")

# ==============================================================================
# The plugin. The webapp is copied into each bundle by scripts/build-plugin.mjs (ui/dist or the
# placeholder), never compiled in: BinaryData would flatten its folders.
juce_add_plugin(Stemista
    BUILD_VERSION "${STEMISTA_BUILD_NUMBER}"
    PLIST_TO_MERGE "<plist><dict><key>StemistaCommit</key><string>${STEMISTA_COMMIT}</string></dict></plist>"
    COMPANY_NAME "Stepista"
    PRODUCT_NAME "${STEMISTA_NAME}"
    DESCRIPTION "YouTube stems in your set's tempo and key"
    BUNDLE_ID "com.stepista.stemista"
    # Standalone app icon; scripts/make-icon.mjs regenerates it from resources/icon/icon.svg.
    ICON_BIG "${CMAKE_CURRENT_SOURCE_DIR}/resources/icon/icon-1024.png"
    PLUGIN_MANUFACTURER_CODE Stpa
    PLUGIN_CODE Stms
    IS_SYNTH TRUE
    NEEDS_MIDI_INPUT TRUE
    NEEDS_MIDI_OUTPUT FALSE
    IS_MIDI_EFFECT FALSE
    EDITOR_WANTS_KEYBOARD_FOCUS TRUE
    AU_MAIN_TYPE kAudioUnitType_MusicDevice
    VST3_CATEGORIES Instrument
    NEEDS_WEBVIEW2 TRUE
    FORMATS ${STEMISTA_FORMATS}
)

target_sources(Stemista PRIVATE
    ${STEMISTA_CORE_SOURCES}
    src/plugin/PluginProcessor.cpp
    src/plugin/PluginEditor.cpp
    ${STEMISTA_PLATFORM_SOURCES}
)

# Only this file sees the build id, so a new commit recompiles it and nothing else.
set_source_files_properties(src/plugin/PluginProcessor.cpp PROPERTIES COMPILE_DEFINITIONS
    "STEMISTA_BUILD_NUMBER=${STEMISTA_BUILD_NUMBER};STEMISTA_COMMIT=\"${STEMISTA_COMMIT}\"")

target_compile_definitions(Stemista PUBLIC
    ${STEMISTA_JUCE_DEFINES}
    JUCE_WEB_BROWSER=1
)

if(WIN32)
    # WebView2 loads at run time, through the WebView2Loader.dll copied next to each binary: the
    # statically linked loader cannot find the Edge runtime inside some hosts (FL Studio, Cubase,
    # Studio One), JUCE falls back to Internet Explorer and the page stays blank. NEEDS_WEBVIEW2
    # brings the SDK's headers; the editor points JUCE at the DLL with withDLLLocation().
    if(NOT WebView2_root_dir)
        message(FATAL_ERROR "The Microsoft.Web.WebView2 NuGet package was not found (plugin/scripts/build-plugin.mjs --webview2 <dir>)")
    endif()
    set(STEMISTA_WEBVIEW2_LOADER "${WebView2_root_dir}/build/native/x64/WebView2Loader.dll")
    target_compile_definitions(Stemista PUBLIC JUCE_USE_WIN_WEBVIEW2=1)
    foreach(format VST3 Standalone)
        add_custom_command(TARGET Stemista_${format} POST_BUILD
            COMMAND ${CMAKE_COMMAND} -E copy_if_different "${STEMISTA_WEBVIEW2_LOADER}" "$<TARGET_FILE_DIR:Stemista_${format}>"
            COMMENT "WebView2Loader.dll next to the ${format} binary")
    endforeach()
endif()

target_link_libraries(Stemista
    PRIVATE
        StemistaData
        juce::juce_audio_utils
        juce::juce_gui_extra
    PUBLIC
        juce::juce_recommended_config_flags
        juce::juce_recommended_lto_flags
        juce::juce_recommended_warning_flags
        stemista_warnings
)

# ==============================================================================
# Tests. Built and run by scripts/run-tests.mjs. They host the processor and its editor as a plugin
# host does (the editor is never put on the desktop: no window).
juce_add_console_app(StemistaTests PRODUCT_NAME "StemistaTests" NEEDS_WEBVIEW2 TRUE)
set_target_properties(StemistaTests PROPERTIES EXCLUDE_FROM_ALL TRUE)

target_sources(StemistaTests PRIVATE
    ${STEMISTA_CORE_SOURCES}
    src/plugin/PluginProcessor.cpp
    src/plugin/PluginEditor.cpp
    ${STEMISTA_PLATFORM_SOURCES}
    tests/TestMain.cpp
    tests/Allocations.cpp
    tests/AudioFileTests.cpp
    tests/AudioThreadTests.cpp
    tests/ContractTests.cpp
    tests/DragStripTests.cpp
    tests/DragWindowsTests.cpp
    tests/EngineTests.cpp
    tests/FakeEngine.cpp
    tests/GoldenTests.cpp
    tests/HoverRelayTests.cpp
    tests/ProcessorTests.cpp
    tests/ResamplerTests.cpp
    tests/StemPlayerTests.cpp
)

target_compile_definitions(StemistaTests PRIVATE
    ${STEMISTA_JUCE_DEFINES}
    JUCE_WEB_BROWSER=1
    JUCE_MODAL_LOOPS_PERMITTED=1
    JucePlugin_Name="${STEMISTA_NAME}"
    JucePlugin_VersionString="${PROJECT_VERSION}"
    STEMISTA_SOURCE_DIR="${CMAKE_CURRENT_SOURCE_DIR}"
)

target_link_libraries(StemistaTests PRIVATE
    StemistaData
    juce::juce_audio_utils
    juce::juce_gui_extra
    juce::juce_recommended_config_flags
    juce::juce_recommended_warning_flags
    stemista_warnings
)

set_target_properties(StemistaTests PROPERTIES RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}/tests")

if(WIN32)
    target_compile_definitions(StemistaTests PRIVATE JUCE_USE_WIN_WEBVIEW2=1)
    add_custom_command(TARGET StemistaTests POST_BUILD
        COMMAND ${CMAKE_COMMAND} -E copy_if_different "${STEMISTA_WEBVIEW2_LOADER}" "$<TARGET_FILE_DIR:StemistaTests>"
        COMMENT "WebView2Loader.dll next to the test binary")
endif()

# ==============================================================================
# The host check (scripts/host-check.mjs). It loads the built VST3 as a DAW does, through JUCE's
# headless VST3 host, so the instance has no editor and no window can exist. Not in Stemista_All.
juce_add_console_app(StemistaHostCheck PRODUCT_NAME "StemistaHostCheck")
set_target_properties(StemistaHostCheck PROPERTIES EXCLUDE_FROM_ALL TRUE RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}/host-check")
target_sources(StemistaHostCheck PRIVATE tools/host-check/HostCheck.cpp)
target_compile_definitions(StemistaHostCheck PRIVATE ${STEMISTA_JUCE_DEFINES} JUCE_PLUGINHOST_VST3=1 JUCE_MODAL_LOOPS_PERMITTED=1)
target_link_libraries(StemistaHostCheck PRIVATE
    juce::juce_audio_processors_headless
    juce::juce_audio_formats
    juce::juce_events
    juce::juce_recommended_config_flags
    juce::juce_recommended_warning_flags
    stemista_warnings
)
if(APPLE)
    target_link_libraries(StemistaHostCheck PRIVATE "-framework CoreGraphics")
endif()

# ==============================================================================
# scripts/vst3-buses.mjs: the VST3's buses as a host reads them through the SDK alone, with nothing of
# JUCE's hosting in between. Not in Stemista_All.
set(STEMISTA_VST3_SDK "${CMAKE_CURRENT_SOURCE_DIR}/JUCE/modules/juce_audio_processors_headless/format_types/VST3_SDK")
add_executable(StemistaVst3Buses EXCLUDE_FROM_ALL scripts/vst3-buses.cpp "${STEMISTA_VST3_SDK}/pluginterfaces/base/funknown.cpp")
target_include_directories(StemistaVst3Buses PRIVATE "${STEMISTA_VST3_SDK}")
set_target_properties(StemistaVst3Buses PROPERTIES RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}/tools")
if(APPLE)
    target_link_libraries(StemistaVst3Buses PRIVATE "-framework CoreFoundation")
elseif(WIN32)
    target_link_libraries(StemistaVst3Buses PRIVATE ole32)
endif()
