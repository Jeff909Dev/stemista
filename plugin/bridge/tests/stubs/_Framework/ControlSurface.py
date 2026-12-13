"""Stand-in for Live's _Framework.ControlSurface, limited to what StemistaBridge calls.

schedule_message hands the task to the c_instance, which runs it on the test's fake main thread.
"""


class ControlSurface:
    def __init__(self, c_instance):
        self._c_instance = c_instance

    def song(self):
        return self._c_instance.song()

    def log_message(self, *message):
        self._c_instance.log_message(" ".join(str(m) for m in message))

    def show_message(self, message):
        self._c_instance.show_message(message)

    def schedule_message(self, delay_in_ticks, callback, parameter=None):
        self._c_instance.schedule(callback)

    def disconnect(self):
        pass
