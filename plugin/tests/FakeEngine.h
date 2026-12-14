#pragma once

// The engine the spawn tests start, and a host that starts it (FakeEngine.cpp): TestMain runs them
// when the test binary is started as `StemistaTests --fake-engine …` or `--fake-host …`.

int runFakeEngine (int argc, char** argv);
int runFakeHost (int argc, char** argv);
