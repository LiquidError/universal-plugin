cmake_minimum_required(VERSION 3.20)
project(UniversalPluginWindows VERSION 0.1.0 LANGUAGES C CXX)

set(CMAKE_C_STANDARD 11)
set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

get_filename_component(UP_ROOT "${CMAKE_CURRENT_SOURCE_DIR}/.." ABSOLUTE)
set(JSENGINE_V8_LIB "${CMAKE_CURRENT_SOURCE_DIR}/jsengine-v8/target/release/jsengine_v8.lib")
set(WEBVIEW2_DIR "${CMAKE_CURRENT_SOURCE_DIR}/third_party/webview2/build/native")
set(VST3SDK_DIR "${CMAKE_CURRENT_SOURCE_DIR}/third_party/vst3sdk")
# Where uprender.exe and up_win_tests.exe go. test.ps1 runs them from build/.
set(UP_OUTPUT_DIR "${UP_ROOT}/build" CACHE PATH "Folder for uprender.exe and up_win_tests.exe")

set(UP_V8_WIN_LIBS
    "${JSENGINE_V8_LIB}"
    msvcprt
    winmm
    dbghelp
    shlwapi
    ws2_32
    userenv
    bcrypt
    ntdll
    advapi32
    ole32
    shell32
    iphlpapi
    psapi
    secur32
    crypt32
    ncrypt
    powrprof
    synchronization  # WaitOnAddress, which Rust's standard library uses from some version after 1.92
)

# ---------------------------------------------------------------------------
# 1. Headless renderer: uprender.exe
# ---------------------------------------------------------------------------
add_executable(uprender
    "${UP_ROOT}/Tools/uprender/main.c"
    "${CMAKE_CURRENT_SOURCE_DIR}/src/UPFingerprintWin.c"
)

target_include_directories(uprender PRIVATE
    "${CMAKE_CURRENT_SOURCE_DIR}/include"
    "${UP_ROOT}/Extension/Sources"
)

if(MSVC)
    target_compile_options(uprender PRIVATE /FIcompat_win.h /W3 /wd4996 /wd4244 /wd4267 /MD)
    target_link_options(uprender PRIVATE /NODEFAULTLIB:libcmt.lib)
endif()

target_link_libraries(uprender PRIVATE ${UP_V8_WIN_LIBS})

set_target_properties(uprender PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY "${UP_OUTPUT_DIR}"
    RUNTIME_OUTPUT_DIRECTORY_RELEASE "${UP_OUTPUT_DIR}"
    RUNTIME_OUTPUT_DIRECTORY_RELWITHDEBINFO "${UP_OUTPUT_DIR}"
    RUNTIME_OUTPUT_DIRECTORY_DEBUG "${UP_OUTPUT_DIR}"
)

# ---------------------------------------------------------------------------
# 1b. Native Windows module unit tests: up_win_tests.exe
# ---------------------------------------------------------------------------
add_executable(up_win_tests
    "${CMAKE_CURRENT_SOURCE_DIR}/tests/test_windows_modules.cpp"
    "${CMAKE_CURRENT_SOURCE_DIR}/src/UPFingerprintWin.c"
    "${CMAKE_CURRENT_SOURCE_DIR}/src/UPWinUtils.h"
    "${CMAKE_CURRENT_SOURCE_DIR}/src/UPWinUtils.cpp"
    "${CMAKE_CURRENT_SOURCE_DIR}/src/UPMediaCodec.h"
    "${CMAKE_CURRENT_SOURCE_DIR}/src/UPMediaCodec.cpp"
    "${CMAKE_CURRENT_SOURCE_DIR}/src/UPFileSyncWin.h"
    "${CMAKE_CURRENT_SOURCE_DIR}/src/UPFileSyncWin.cpp"
    "${CMAKE_CURRENT_SOURCE_DIR}/src/UPUnsavedEdits.h"
    "${CMAKE_CURRENT_SOURCE_DIR}/src/UPMidiBlock.h"
    "${CMAKE_CURRENT_SOURCE_DIR}/src/UPControlServer.h"
    "${CMAKE_CURRENT_SOURCE_DIR}/src/UPControlServer.cpp"
    "${CMAKE_CURRENT_SOURCE_DIR}/src/UPHttpClient.h"
    "${CMAKE_CURRENT_SOURCE_DIR}/src/UPHttpClient.cpp"
    "${CMAKE_CURRENT_SOURCE_DIR}/src/UPAISession.h"
    "${CMAKE_CURRENT_SOURCE_DIR}/src/UPAISession.cpp"
)

target_include_directories(up_win_tests PRIVATE
    "${CMAKE_CURRENT_SOURCE_DIR}/include"
    "${CMAKE_CURRENT_SOURCE_DIR}/src"
    "${CMAKE_CURRENT_SOURCE_DIR}/third_party/include"
    "${UP_ROOT}/Extension/Sources"
)

target_compile_definitions(up_win_tests PRIVATE
    NOMINMAX
    UNICODE
    _UNICODE
)

if(MSVC)
    target_compile_options(up_win_tests PRIVATE /W3 /wd4996 /wd4244 /wd4267 /utf-8 /MD)
endif()

target_link_libraries(up_win_tests PRIVATE
    bcrypt
    crypt32
    ws2_32
    winhttp
    rpcrt4
    shell32
    ole32
    mfplat
    mfreadwrite
    mfuuid
)

set_target_properties(up_win_tests PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY "${UP_OUTPUT_DIR}"
    RUNTIME_OUTPUT_DIRECTORY_RELEASE "${UP_OUTPUT_DIR}"
    RUNTIME_OUTPUT_DIRECTORY_RELWITHDEBINFO "${UP_OUTPUT_DIR}"
    RUNTIME_OUTPUT_DIRECTORY_DEBUG "${UP_OUTPUT_DIR}"
)

# ---------------------------------------------------------------------------
# 2. Steinberg VST3 SDK + UniversalPlugin.vst3 bundle
# ---------------------------------------------------------------------------
if(EXISTS "${VST3SDK_DIR}/CMakeLists.txt")
    set(SMTG_ADD_VSTGUI OFF CACHE BOOL "" FORCE)
    set(SMTG_ENABLE_VSTGUI_SUPPORT OFF CACHE BOOL "" FORCE)
    set(SMTG_ADD_VST3_PLUGINS_SAMPLES OFF CACHE BOOL "" FORCE)
    set(SMTG_ADD_VST3_HOSTING_SAMPLES ON CACHE BOOL "" FORCE)
    set(SMTG_ADD_VST3_UTILITIES ON CACHE BOOL "" FORCE)
    set(SMTG_CREATE_PLUGIN_LINK OFF CACHE BOOL "" FORCE)
    set(SMTG_RUN_VST_VALIDATOR OFF CACHE BOOL "" FORCE)
    set(SMTG_ENABLE_VST3_PLUGIN_EXAMPLES OFF CACHE BOOL "" FORCE)
    set(SMTG_ENABLE_VST3_HOSTING_EXAMPLES ON CACHE BOOL "" FORCE)

    add_subdirectory("${VST3SDK_DIR}" "${CMAKE_BINARY_DIR}/vst3sdk")

    smtg_add_vst3plugin(UniversalPlugin
        "${VST3SDK_DIR}/public.sdk/source/vst/vstsinglecomponenteffect.cpp"
        "${CMAKE_CURRENT_SOURCE_DIR}/src/UPFingerprintWin.c"
        "${CMAKE_CURRENT_SOURCE_DIR}/src/UPWinUtils.h"
        "${CMAKE_CURRENT_SOURCE_DIR}/src/UPWinUtils.cpp"
        "${CMAKE_CURRENT_SOURCE_DIR}/src/UPMediaCodec.h"
        "${CMAKE_CURRENT_SOURCE_DIR}/src/UPMediaCodec.cpp"
        "${CMAKE_CURRENT_SOURCE_DIR}/src/UPFileSyncWin.h"
        "${CMAKE_CURRENT_SOURCE_DIR}/src/UPFileSyncWin.cpp"
        "${CMAKE_CURRENT_SOURCE_DIR}/src/UPUnsavedEdits.h"
        "${CMAKE_CURRENT_SOURCE_DIR}/src/UPMidiBlock.h"
        "${CMAKE_CURRENT_SOURCE_DIR}/src/UPControlServer.h"
        "${CMAKE_CURRENT_SOURCE_DIR}/src/UPControlServer.cpp"
        "${CMAKE_CURRENT_SOURCE_DIR}/src/UPHttpClient.h"
        "${CMAKE_CURRENT_SOURCE_DIR}/src/UPHttpClient.cpp"
        "${CMAKE_CURRENT_SOURCE_DIR}/src/UPAISession.h"
        "${CMAKE_CURRENT_SOURCE_DIR}/src/UPAISession.cpp"
        "${CMAKE_CURRENT_SOURCE_DIR}/src/UPWebView.h"
        "${CMAKE_CURRENT_SOURCE_DIR}/src/UPWebView.cpp"
        "${CMAKE_CURRENT_SOURCE_DIR}/src/UPVst3Plugin.h"
        "${CMAKE_CURRENT_SOURCE_DIR}/src/UPVst3Plugin.cpp"
        "${CMAKE_CURRENT_SOURCE_DIR}/src/UPVst3Factory.cpp"
    )

    target_include_directories(UniversalPlugin PRIVATE
        "${CMAKE_CURRENT_SOURCE_DIR}/include"
        "${CMAKE_CURRENT_SOURCE_DIR}/third_party/include"
        "${WEBVIEW2_DIR}/include"
        "${UP_ROOT}/Extension/Sources"
    )

    target_compile_definitions(UniversalPlugin PRIVATE
        NOMINMAX
        UNICODE
        _UNICODE
    )

    if(MSVC)
        target_compile_options(UniversalPlugin PRIVATE /W3 /wd4996 /wd4244 /wd4267 /utf-8 /MD)
        target_link_options(UniversalPlugin PRIVATE /NODEFAULTLIB:libcmt.lib)
    endif()

    target_link_libraries(UniversalPlugin PRIVATE
        sdk
        "${WEBVIEW2_DIR}/x64/WebView2LoaderStatic.lib"
        ${UP_V8_WIN_LIBS}
        winhttp
        rpcrt4
        version
        user32
        gdi32
        comdlg32
        mfplat
        mfreadwrite
        mfuuid
    )

    # Extension/Resources and the Studio bundle (Windows/ui/dist) into UniversalPlugin.vst3/Contents/Resources/.
    # A target of their own, which runs on every build: after a change to them alone the plug-in isn't
    # linked again, and a step after its link would not run.
    set(UP_STAGE_RESOURCES
        COMMAND ${CMAKE_COMMAND} -E copy_directory
            "${UP_ROOT}/Extension/Resources"
            "$<TARGET_FILE_DIR:UniversalPlugin>/../Resources"
    )
    if(EXISTS "${CMAKE_CURRENT_SOURCE_DIR}/ui/dist/index.html")
        # Emptied first, so files from an older bundle don't stay
        list(APPEND UP_STAGE_RESOURCES
            COMMAND ${CMAKE_COMMAND} -E remove_directory
                "$<TARGET_FILE_DIR:UniversalPlugin>/../Resources/studio"
            COMMAND ${CMAKE_COMMAND} -E copy_directory
                "${CMAKE_CURRENT_SOURCE_DIR}/ui/dist"
                "$<TARGET_FILE_DIR:UniversalPlugin>/../Resources/studio"
        )
    endif()
    add_custom_target(UniversalPluginResources ${UP_STAGE_RESOURCES}
        COMMENT "Copying Extension/Resources and Windows/ui/dist into UniversalPlugin.vst3/Contents/Resources"
        VERBATIM
    )
    add_dependencies(UniversalPlugin UniversalPluginResources)
endif()
