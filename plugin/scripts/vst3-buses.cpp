// Prints the audio buses a VST3 bundle declares, as a VST3 host reads them through the SDK's own
// interfaces: for each bus its direction, name, channels, type (main or aux) and whether it is
// active by default, and the class's subcategories. Stemista is an instrument with one stereo
// output and no input. Built (CMake target StemistaVst3Buses) and run by vst3-buses.mjs.
//
//   vst3-buses <path to .vst3>

#define INIT_CLASS_IID
#include "pluginterfaces/base/ipluginbase.h"
#include "pluginterfaces/vst/ivstaudioprocessor.h"
#include "pluginterfaces/vst/ivstcomponent.h"

#ifdef _WIN32
 #ifndef NOMINMAX
  #define NOMINMAX
 #endif
 #include <windows.h>
#else
 #include <CoreFoundation/CoreFoundation.h>
 #include <dlfcn.h>
#endif

#include <cstdio>
#include <string>

using namespace Steinberg;

namespace
{
    std::string utf8 (const Vst::TChar* s)
    {
        std::string out;
        for (; *s != 0; ++s)
            out += *s < 128 ? (char) *s : '?';
        return out;
    }

    int fail (const char* what)
    {
        std::fprintf (stderr, "vst3-buses: %s\n", what);
        return 1;
    }
}

int main (int argc, char** argv)
{
    if (argc != 2)
        return fail ("usage: vst3-buses <path to .vst3>");
    std::string bundlePath = argv[1];
    while (bundlePath.size() > 1 && (bundlePath.back() == '/' || bundlePath.back() == '\\'))
        bundlePath.pop_back();
    const auto slash = bundlePath.find_last_of ("/\\");
    const auto name = bundlePath.substr (slash + 1, bundlePath.rfind (".vst3") - slash - 1);
    using GetFactory = IPluginFactory* (*)();
   #ifdef _WIN32
    // The module of a VST3 bundle on Windows: Contents/x86_64-win/<name>.vst3, a DLL. The path is ASCII
    // here (the build tree).
    HMODULE module = LoadLibraryA ((bundlePath + "\\Contents\\x86_64-win\\" + name + ".vst3").c_str());
    if (module == nullptr)
        return fail (("LoadLibrary failed, error " + std::to_string (GetLastError())).c_str());
    using InitDll = bool (*)();
    auto init = (InitDll) GetProcAddress (module, "InitDll");
    auto getFactory = (GetFactory) GetProcAddress (module, "GetPluginFactory");
    if (getFactory == nullptr)
        return fail ("not a VST3 module (no GetPluginFactory)");
    if (init != nullptr && ! init())
        return fail ("InitDll failed");
   #else
    void* module = dlopen ((bundlePath + "/Contents/MacOS/" + name).c_str(), RTLD_NOW | RTLD_LOCAL);
    if (module == nullptr)
        return fail (dlerror());

    using BundleEntry = bool (*) (CFBundleRef);
    auto entry = (BundleEntry) dlsym (module, "bundleEntry");
    auto getFactory = (GetFactory) dlsym (module, "GetPluginFactory");
    if (entry == nullptr || getFactory == nullptr)
        return fail ("not a VST3 module (no bundleEntry or GetPluginFactory)");

    auto* path = CFStringCreateWithCString (nullptr, bundlePath.c_str(), kCFStringEncodingUTF8);
    auto* url = CFURLCreateWithFileSystemPath (nullptr, path, kCFURLPOSIXPathStyle, true);
    auto* bundle = CFBundleCreate (nullptr, url);
    if (bundle == nullptr || ! entry (bundle))
        return fail ("bundleEntry failed");
   #endif

    auto* factory = getFactory();
    if (factory == nullptr)
        return fail ("no factory");
    int found = 0;
    for (int32 i = 0; i < factory->countClasses(); ++i)
    {
        PClassInfo info;
        if (factory->getClassInfo (i, &info) != kResultOk || std::string (info.category) != kVstAudioEffectClass)
            continue;
        Vst::IComponent* component = nullptr;
        if (factory->createInstance (info.cid, Vst::IComponent::iid, (void**) &component) != kResultOk || component == nullptr)
            return fail ("createInstance failed");
        if (component->initialize (nullptr) != kResultOk)
            return fail ("initialize failed");
        std::printf ("%s\n", info.name);
        IPluginFactory2* factory2 = nullptr;
        if (factory->queryInterface (IPluginFactory2::iid, (void**) &factory2) == kResultOk && factory2 != nullptr)
        {
            PClassInfo2 info2;
            if (factory2->getClassInfo2 (i, &info2) == kResultOk)
                std::printf ("  subcategories: %s\n", info2.subCategories);
            factory2->release();
        }
        for (auto dir : { Vst::kInput, Vst::kOutput })
            for (int32 b = 0; b < component->getBusCount (Vst::kAudio, dir); ++b)
            {
                Vst::BusInfo bus {};
                component->getBusInfo (Vst::kAudio, dir, b, bus);
                std::printf ("  %s bus %d \"%s\": %d channels, %s, %s\n", dir == Vst::kInput ? "input" : "output", b, utf8 (bus.name).c_str(),
                             bus.channelCount, bus.busType == Vst::kAux ? "aux" : "main",
                             (bus.flags & Vst::BusInfo::kDefaultActive) != 0 ? "active by default" : "inactive by default");
                ++found;
            }
        component->terminate();
        component->release();
    }
    factory->release();
    return found > 0 ? 0 : fail ("no audio buses");
}
