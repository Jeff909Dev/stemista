// stemista-render: renders one stem through a song's tempo map with signalsmith-stretch (MIT), in one pass with
// its transpose and optional formant compensation (docs/design.md, "Tempo lock").
//
//   stemista-render <map.json> <in.wav> <out.wav> [--semitones S] [--formant on|off]
//
// map.json:
//   {"anchors": [[inSec, outSec], ...], "outputSamples": N, "semitones": S, "formant": true|false}
//
// Each anchor says that the input at inSec seconds sounds at outSec seconds of the output (beat k of the source at
// its grid line). Both columns increase strictly. Between two anchors the rate is constant; before the first and
// after the last the nearest segment's rate continues (the pickup and the tail keep their ratio). Input outside the
// file is silence, so an output that starts before the file (the pickup's bars) starts silent.
//
// Anchor k lands on output sample round(outSec_k * rate): every segment is fed as a whole, from its rounded start
// to its rounded end, so the rounding of one segment never moves the next. The stretcher is primed with
// outputSeek and fed its own latency ahead (zeros past the end, which flushes it), so output sample u is the input
// the map names for u, not that input delayed by the stretcher's latency.
//
// The WAV is read as 16/24/32-bit PCM or 32/64-bit float, any channel count; the output is 32-bit float at the
// input's rate and channel count, exactly outputSamples long. Exit 0 on success, 2 on bad arguments, 1 on I/O errors.
//
// Paths are UTF-8. On Windows main() would get its arguments in the PC's ANSI code page, which cannot spell every
// file name (a song title in Japanese, a user name in Polish): there wmain() takes them as UTF-16, and files open
// by their UTF-16 names.
#include "signalsmith-stretch/signalsmith-stretch.h"

#include <algorithm>
#include <cctype>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <utility>
#include <vector>

#ifdef _WIN32
#define NOMINMAX
#define WIN32_LEAN_AND_MEAN
#include <share.h>
#include <windows.h>
#endif

namespace {

// --- a small JSON reader, enough for the map ------------------------------------------------------------------

struct Json {
	enum Type { Null, Bool, Number, String, Array, Object } type = Null;
	bool boolean = false;
	double number = 0;
	std::string text;
	std::vector<Json> items;
	std::vector<std::pair<std::string, Json>> fields;

	const Json *get(const char *name) const {
		for (auto &f : fields)
			if (f.first == name) return &f.second;
		return nullptr;
	}
};

struct Parser {
	const char *p, *end;
	bool ok = true;

	void space() {
		while (p < end && std::isspace(static_cast<unsigned char>(*p))) ++p;
	}
	bool literal(const char *word) {
		size_t n = std::strlen(word);
		if (size_t(end - p) >= n && std::strncmp(p, word, n) == 0) {
			p += n;
			return true;
		}
		return false;
	}
	std::string string() {
		std::string out;
		++p;  // opening quote
		while (p < end && *p != '"') {
			if (*p == '\\' && p + 1 < end) {
				++p;
				switch (*p) {
					case 'n': out += '\n'; break;
					case 't': out += '\t'; break;
					case 'u': p += std::min<ptrdiff_t>(4, end - p - 1); out += '?'; break;
					default: out += *p;
				}
				++p;
			} else {
				out += *p++;
			}
		}
		if (p >= end) ok = false;
		else ++p;
		return out;
	}
	Json value() {
		Json v;
		space();
		if (p >= end) { ok = false; return v; }
		if (*p == '{') {
			v.type = Json::Object;
			++p;
			space();
			if (p < end && *p == '}') { ++p; return v; }
			while (ok) {
				space();
				if (p >= end || *p != '"') { ok = false; break; }
				std::string name = string();
				space();
				if (p >= end || *p != ':') { ok = false; break; }
				++p;
				v.fields.emplace_back(name, value());
				space();
				if (p < end && *p == ',') { ++p; continue; }
				if (p < end && *p == '}') { ++p; break; }
				ok = false;
			}
		} else if (*p == '[') {
			v.type = Json::Array;
			++p;
			space();
			if (p < end && *p == ']') { ++p; return v; }
			while (ok) {
				v.items.push_back(value());
				space();
				if (p < end && *p == ',') { ++p; continue; }
				if (p < end && *p == ']') { ++p; break; }
				ok = false;
			}
		} else if (*p == '"') {
			v.type = Json::String;
			v.text = string();
		} else if (literal("true")) {
			v.type = Json::Bool;
			v.boolean = true;
		} else if (literal("false")) {
			v.type = Json::Bool;
		} else if (literal("null")) {
		} else {
			char *after = nullptr;
			v.number = std::strtod(p, &after);
			if (after == p) ok = false;
			v.type = Json::Number;
			p = after;
		}
		return v;
	}
};

// --- files ----------------------------------------------------------------------------------------------------

#ifdef _WIN32
std::wstring widen(const std::string &s) {
	int n = MultiByteToWideChar(CP_UTF8, 0, s.data(), int(s.size()), nullptr, 0);
	std::wstring w(size_t(n), L'\0');
	if (n > 0) MultiByteToWideChar(CP_UTF8, 0, s.data(), int(s.size()), w.data(), n);
	return w;
}

std::string narrow(const wchar_t *w) {
	int n = WideCharToMultiByte(CP_UTF8, 0, w, -1, nullptr, 0, nullptr, nullptr);
	std::string s(size_t(n > 1 ? n - 1 : 0), '\0');
	if (n > 1) WideCharToMultiByte(CP_UTF8, 0, w, -1, s.data(), n, nullptr, nullptr);
	return s;
}

// Shared like fopen's files elsewhere: the stems' renders all read the same map at once.
FILE *openFile(const std::string &path, const char *mode) {
	return _wfsopen(widen(path).c_str(), widen(mode).c_str(), _SH_DENYNO);
}

bool replaceFile(const std::string &from, const std::string &to) {
	return MoveFileExW(widen(from).c_str(), widen(to).c_str(), MOVEFILE_REPLACE_EXISTING) != 0;
}
#else
FILE *openFile(const std::string &path, const char *mode) { return std::fopen(path.c_str(), mode); }

bool replaceFile(const std::string &from, const std::string &to) { return std::rename(from.c_str(), to.c_str()) == 0; }
#endif

bool readFile(const std::string &path, std::string &out) {
	FILE *f = openFile(path, "rb");
	if (!f) return false;
	char buffer[1 << 16];
	size_t got;
	while ((got = std::fread(buffer, 1, sizeof buffer, f)) > 0) out.append(buffer, got);
	std::fclose(f);
	return true;
}

// --- WAV ------------------------------------------------------------------------------------------------------

struct Audio {
	int channels = 0;
	double rate = 0;
	std::vector<std::vector<float>> data;  // [channel][frame]
	size_t frames() const { return data.empty() ? 0 : data[0].size(); }
};

uint32_t u32(const unsigned char *b) { return b[0] | (b[1] << 8) | (b[2] << 16) | (uint32_t(b[3]) << 24); }
uint16_t u16(const unsigned char *b) { return uint16_t(b[0] | (b[1] << 8)); }

bool readWav(const std::string &path, Audio &audio, std::string &error) {
	std::string bytes;
	if (!readFile(path, bytes)) { error = "cannot read " + path; return false; }
	auto *b = reinterpret_cast<const unsigned char *>(bytes.data());
	size_t size = bytes.size();
	if (size < 12 || std::memcmp(b, "RIFF", 4) != 0 || std::memcmp(b + 8, "WAVE", 4) != 0) {
		error = "not a RIFF/WAVE file";
		return false;
	}
	int format = 0, bits = 0;
	const unsigned char *data = nullptr;
	size_t dataSize = 0;
	for (size_t at = 12; at + 8 <= size;) {
		uint32_t chunk = u32(b + at + 4);
		const unsigned char *body = b + at + 8;
		size_t available = std::min<size_t>(chunk, size - at - 8);
		if (std::memcmp(b + at, "fmt ", 4) == 0 && available >= 16) {
			format = u16(body);
			audio.channels = u16(body + 2);
			audio.rate = u32(body + 4);
			bits = u16(body + 14);
			if (format == 0xFFFE && available >= 26) format = u16(body + 24);  // WAVE_FORMAT_EXTENSIBLE's subformat
		} else if (std::memcmp(b + at, "data", 4) == 0) {
			data = body;
			dataSize = available;
		}
		at += 8 + size_t(chunk) + (chunk & 1);
	}
	if (!data || audio.channels < 1 || audio.rate < 1) { error = "no fmt or data chunk"; return false; }
	bool pcm = format == 1 && (bits == 16 || bits == 24 || bits == 32);
	bool floating = format == 3 && (bits == 32 || bits == 64);
	if (!pcm && !floating) { error = "unsupported WAV format " + std::to_string(format) + "/" + std::to_string(bits); return false; }
	size_t bytesPerSample = size_t(bits / 8), frames = dataSize / (bytesPerSample * audio.channels);
	audio.data.assign(audio.channels, std::vector<float>(frames));
	for (size_t i = 0; i < frames; ++i) {
		for (int c = 0; c < audio.channels; ++c) {
			const unsigned char *s = data + (i * audio.channels + c) * bytesPerSample;
			float v;
			if (floating && bits == 32) { std::memcpy(&v, s, 4); }
			else if (floating) { double d; std::memcpy(&d, s, 8); v = float(d); }
			else if (bits == 16) v = int16_t(u16(s)) / 32768.0f;
			else if (bits == 24) v = (int32_t(uint32_t(s[0]) << 8 | uint32_t(s[1]) << 16 | uint32_t(s[2]) << 24) >> 8) / 8388608.0f;
			else v = float(int32_t(u32(s)) / 2147483648.0);
			audio.data[c][i] = v;
		}
	}
	return true;
}

void put32(std::string &out, uint32_t v) { for (int i = 0; i < 4; ++i) out += char((v >> (8 * i)) & 0xFF); }
void put16(std::string &out, uint16_t v) { out += char(v & 0xFF); out += char(v >> 8); }

bool writeWav(const std::string &path, const std::vector<std::vector<float>> &data, int channels, double rate) {
	size_t frames = data.empty() ? 0 : data[0].size();
	uint32_t dataBytes = uint32_t(frames * channels * 4);
	std::string header;
	header += "RIFF";
	put32(header, 4 + 26 + 12 + 8 + dataBytes);
	header += "WAVE";
	header += "fmt ";
	put32(header, 18);
	put16(header, 3);  // IEEE float
	put16(header, uint16_t(channels));
	put32(header, uint32_t(rate));
	put32(header, uint32_t(rate) * channels * 4);
	put16(header, uint16_t(channels * 4));
	put16(header, 32);
	put16(header, 0);  // cbSize
	header += "fact";
	put32(header, 4);
	put32(header, uint32_t(frames));
	header += "data";
	put32(header, dataBytes);
	std::string tmp = path + ".part";
	FILE *f = openFile(tmp, "wb");
	if (!f) return false;
	bool ok = std::fwrite(header.data(), 1, header.size(), f) == header.size();
	std::vector<float> interleaved(size_t(channels) * 8192);
	for (size_t start = 0; ok && start < frames; start += 8192) {
		size_t n = std::min<size_t>(8192, frames - start);
		for (size_t i = 0; i < n; ++i)
			for (int c = 0; c < channels; ++c) interleaved[i * channels + c] = data[c][start + i];
		ok = std::fwrite(interleaved.data(), sizeof(float), n * channels, f) == n * channels;
	}
	ok = std::fclose(f) == 0 && ok;
	return ok && replaceFile(tmp, path);
}

// --- the map --------------------------------------------------------------------------------------------------

// Output sample (integer, the anchor's rounded position) -> input sample (real), piecewise linear.
struct Map {
	std::vector<double> in;  // input samples
	std::vector<double> out;  // output samples, integers

	double slope(size_t k) const { return (in[k + 1] - in[k]) / (out[k + 1] - out[k]); }

	double inputAt(double u) const {
		if (in.size() == 1) return in[0] + (u - out[0]);
		if (u <= out.front()) return in.front() + (u - out.front()) * slope(0);
		if (u >= out.back()) return in.back() + (u - out.back()) * slope(in.size() - 2);
		size_t k = size_t(std::upper_bound(out.begin(), out.end(), u) - out.begin()) - 1;
		return in[k] + (u - out[k]) * slope(k);
	}
};

int usage(const char *why) {
	std::fprintf(stderr, "stemista-render: %s\nusage: stemista-render <map.json> <in.wav> <out.wav> [--semitones S] [--formant on|off]\n", why);
	return 2;
}

}  // namespace

int run(const std::vector<std::string> &argv) {
	const int argc = int(argv.size());
	if (argc < 4) return usage("missing arguments");
	std::string mapText;
	if (!readFile(argv[1], mapText)) return usage("cannot read the map");
	Parser parser{mapText.data(), mapText.data() + mapText.size()};
	Json spec = parser.value();
	if (!parser.ok || spec.type != Json::Object) return usage("the map is not a JSON object");

	const Json *anchors = spec.get("anchors"), *samples = spec.get("outputSamples");
	if (!anchors || anchors->type != Json::Array || anchors->items.empty()) return usage("the map has no anchors");
	if (!samples || samples->type != Json::Number || samples->number < 1) return usage("outputSamples must be a positive number");
	double semitones = 0;
	bool formant = false;
	if (const Json *s = spec.get("semitones"); s && s->type == Json::Number) semitones = s->number;
	if (const Json *f = spec.get("formant"); f && f->type == Json::Bool) formant = f->boolean;
	for (int i = 4; i < argc; ++i) {
		std::string arg = argv[i];
		if (arg == "--semitones" && i + 1 < argc) semitones = std::atof(argv[++i].c_str());
		else if (arg == "--formant" && i + 1 < argc) formant = argv[++i] == "on";
		else return usage(("unknown argument " + arg).c_str());
	}
	if (!(std::fabs(semitones) <= 24)) return usage("semitones must lie in [-24, 24]");

	Audio input;
	std::string error;
	if (!readWav(argv[2], input, error)) {
		std::fprintf(stderr, "stemista-render: %s: %s\n", argv[2].c_str(), error.c_str());
		return 1;
	}
	const double rate = input.rate;
	const int channels = input.channels;
	const long outFrames = long(std::llround(samples->number));
	const long inFrames = long(input.frames());

	Map map;
	for (auto &pair : anchors->items) {
		if (pair.type != Json::Array || pair.items.size() != 2) return usage("an anchor is not a pair");
		double in = pair.items[0].number * rate, out = double(std::llround(pair.items[1].number * rate));
		if (!map.in.empty() && (in <= map.in.back() || out <= map.out.back()))
			return usage("anchors must increase strictly in both columns (after rounding to samples)");
		map.in.push_back(in);
		map.out.push_back(out);
	}

	signalsmith::stretch::SignalsmithStretch<float> stretch(0x5eed);  // seeded: renders repeat bit for bit
	stretch.presetDefault(channels, float(rate));
	stretch.setTransposeSemitones(float(semitones), float(8000 / rate));
	if (formant) {
		stretch.setFormantSemitones(0, true);  // the formants stay where they were while the pitch moves
		stretch.setFormantBase(0);  // detect the pitch
	} else {
		stretch.setFormantFactor(1, false);
	}
	const long inLat = stretch.inputLatency(), outLat = stretch.outputLatency();

	// The input sits at `pad` in a zero-padded buffer, so the map can read before and after the file.
	const long pad = std::max<long>(0, long(std::ceil(-map.inputAt(0)))) + 2;
	auto fed = [&](long u) { return long(std::llround(map.inputAt(double(u + outLat)) + pad)) + inLat; };
	const long bufferFrames = std::max<long>(pad + inFrames, fed(outFrames)) + 2;
	std::vector<std::vector<float>> buffer(channels, std::vector<float>(size_t(bufferFrames), 0.0f));
	for (int c = 0; c < channels; ++c) std::copy(input.data[c].begin(), input.data[c].end(), buffer[c].begin() + pad);
	input.data.clear();
	input.data.shrink_to_fit();

	std::vector<std::vector<float>> output(channels, std::vector<float>(size_t(outFrames), 0.0f));
	std::vector<float *> ins(channels), outs(channels);

	// Prime: after outputSeek the next output sample is the input at buffer index `first`.
	const long first = long(std::llround(map.inputAt(0) + pad));
	long at = fed(0);
	for (int c = 0; c < channels; ++c) ins[c] = buffer[c].data() + first;
	stretch.outputSeek(ins, int(at - first));

	// Process in blocks that never straddle an anchor (each call has one rate), at most `block` samples long.
	std::vector<long> breaks;
	for (double o : map.out) {
		long b = long(o) - outLat;  // the output sample whose fed input crosses the anchor
		if (b > 0 && b < outFrames) breaks.push_back(b);
	}
	const long block = 512;
	size_t nextBreak = 0;
	for (long u = 0; u < outFrames;) {
		while (nextBreak < breaks.size() && breaks[nextBreak] <= u) ++nextBreak;
		long next = std::min(outFrames, u + block);
		if (nextBreak < breaks.size()) next = std::min(next, breaks[nextBreak]);
		long until = fed(next);
		for (int c = 0; c < channels; ++c) {
			ins[c] = buffer[c].data() + at;
			outs[c] = output[c].data() + u;
		}
		stretch.process(ins, int(std::max<long>(0, until - at)), outs, int(next - u));
		at = std::max(at, until);
		u = next;
	}

	if (!writeWav(argv[3], output, channels, rate)) {
		std::fprintf(stderr, "stemista-render: cannot write %s\n", argv[3].c_str());
		return 1;
	}
	return 0;
}

#ifdef _WIN32
int wmain(int argc, wchar_t **argv) {
	std::vector<std::string> args;
	for (int i = 0; i < argc; ++i) args.push_back(narrow(argv[i]));
	return run(args);
}
#else
int main(int argc, char **argv) { return run(std::vector<std::string>(argv, argv + argc)); }
#endif
