#include "public.sdk/source/main/pluginfactory.h"
#include "pluginterfaces/vst/ivstaudioprocessor.h"
#include "UPVst3Plugin.h"

#define UP_VENDOR "Ink & Switch (unofficial Windows port)" // the folder in Live's browser
#define UP_URL "https://github.com/LiquidError/universal-plugin"
#define UP_EMAIL ""
#define UP_VERSION "0.1.0"

BEGIN_FACTORY_DEF(UP_VENDOR, UP_URL, UP_EMAIL)

    DEF_CLASS2(INLINE_UID_FROM_FUID(up::kUPInstrumentUID),
               PClassInfo::kManyInstances,
               kVstAudioEffectClass,
               "Universal Plug-In",
               0,
               Steinberg::Vst::PlugType::kInstrumentSynth,
               UP_VERSION,
               kVstVersionString,
               up::UPVst3Plugin::createInstrument)

    DEF_CLASS2(INLINE_UID_FROM_FUID(up::kUPMidiEffectUID),
               PClassInfo::kManyInstances,
               kVstAudioEffectClass,
               "Universal Plug-In (MIDI + audio)",
               0,
               Steinberg::Vst::PlugType::kFx,
               UP_VERSION,
               kVstVersionString,
               up::UPVst3Plugin::createMidiEffect)

    DEF_CLASS2(INLINE_UID_FROM_FUID(up::kUPAudioEffectUID),
               PClassInfo::kManyInstances,
               kVstAudioEffectClass,
               "Universal Plug-In (audio effect)",
               0,
               Steinberg::Vst::PlugType::kFx,
               UP_VERSION,
               kVstVersionString,
               up::UPVst3Plugin::createAudioEffect)

END_FACTORY
