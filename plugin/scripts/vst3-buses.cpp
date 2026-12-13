// Prints the audio buses a VST3 bundle declares, as a VST3 host reads them through the SDK's own
// interfaces: for each bus its direction, name, channels, type (main or aux) and whether it is
// active by default, and the class's subcategories. Stemista is an instrument with one stereo
// output and no input. Built and run by vst3-buses.mjs.
//
//   vst3-buses <path to .vst3>

#define INIT_CLASS_IID
#include "pluginterfaces/base/ipluginbase.h"
#include "pluginterfaces/vst/ivstaudioprocessor.h"
#include "pluginterfaces/vst/ivstcomponent.h"

#include <CoreFoundation/CoreFoundation.h>
#include <dlfcn.h>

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
    const std::string bundlePath = argv[1];
    const auto name = bundlePath.substr (bundlePath.find_last_of ('/') + 1, bundlePath.rfind (".vst3") - bundlePath.find_last_of ('/') - 1);
    void* module = dlopen ((bundlePath + "/Contents/MacOS/" + name).c_str(), RTLD_NOW | RTLD_LOCAL);
    if (module == nullptr)
        return fail (dlerror());

    using BundleEntry = bool (*) (CFBundleRef);
    using GetFactory = IPluginFactory* (*)();
    auto entry = (BundleEntry) dlsym (module, "bundleEntry");
    auto getFactory = (GetFactory) dlsym (module, "GetPluginFactory");
    if (entry == nullptr || getFactory == nullptr)
        return fail ("not a VST3 module (no bundleEntry or GetPluginFactory)");

    auto* path = CFStringCreateWithCString (nullptr, bundlePath.c_str(), kCFStringEncodingUTF8);
    auto* url = CFURLCreateWithFileSystemPath (nullptr, path, kCFURLPOSIXPathStyle, true);
    auto* bundle = CFBundleCreate (nullptr, url);
    if (bundle == nullptr || ! entry (bundle))
        return fail ("bundleEntry failed");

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
