#include "Resampler.h"

#include <cmath>
#include <cstdint>
#include <numeric>
#include <vector>

#if JUCE_MAC || JUCE_IOS
 #include <Accelerate/Accelerate.h>
#endif

namespace st::resampler
{

namespace
{
    constexpr double kPi = 3.14159265358979323846;
    constexpr std::int64_t kMaxExactPhases = 4096;
    constexpr int kBlendPhases = 2048;

    /** The modified Bessel function of the first kind, order 0 (libc++ has no std::cyl_bessel_i). */
    double besselI0 (double x)
    {
        double sum = 1, term = 1;
        const double q = x * x / 4;
        for (int k = 1; k < 200; ++k)
        {
            term *= q / ((double) k * k);
            sum += term;
            if (term < sum * 1e-17)
                break;
        }
        return sum;
    }

    /** The filter of a conversion: its cutoff and length, both in input samples. */
    struct Design
    {
        double cutoff = 0.5;   // half-amplitude point, cycles per input sample
        double beta = 0;
        int half = 1;          // taps on each side of the output sample's position
    };

    Design design (double fromRate, double toRate)
    {
        const double nyquist = 0.5 * std::min (fromRate, toRate);
        const double pass = kPassband * nyquist;
        const double transition = (nyquist - pass) / fromRate;   // in cycles per input sample
        Design d;
        d.cutoff = 0.5 * (pass + nyquist) / fromRate;
        d.beta = 0.1102 * (kStopbandDb - 8.7);
        // Kaiser's estimate of the length for this stopband and transition width.
        const double taps = (kStopbandDb - 7.95) / (2.285 * 2.0 * kPi * transition);
        d.half = std::max (2, (int) std::ceil (taps / 2.0));
        return d;
    }

    /** One phase: the taps for an output sample `frac` input samples past input sample j0, read
        from input j0 - half + 1 on, normalised so a constant passes unchanged. */
    void phase (const Design& d, double frac, float* out)
    {
        const int width = 2 * d.half;
        const double i0Beta = besselI0 (d.beta);
        double sum = 0;
        std::vector<double> taps ((size_t) width);
        for (int m = 0; m < width; ++m)
        {
            const double t = (double) (m - d.half + 1) - frac;   // input sample minus the output's position
            const double r = t / (double) d.half;
            const double window = std::abs (r) >= 1.0 ? 0.0 : besselI0 (d.beta * std::sqrt (1.0 - r * r)) / i0Beta;
            const double x = 2.0 * d.cutoff * t;
            const double sinc = std::abs (x) < 1e-12 ? 1.0 : std::sin (kPi * x) / (kPi * x);
            taps[(size_t) m] = 2.0 * d.cutoff * sinc * window;
            sum += taps[(size_t) m];
        }
        for (int m = 0; m < width; ++m)
            out[m] = (float) (taps[(size_t) m] / sum);
    }

    float dot (const float* a, const float* b, int n)
    {
       #if JUCE_MAC || JUCE_IOS
        float result = 0;
        vDSP_dotpr (a, 1, b, 1, &result, (vDSP_Length) n);
        return result;
       #else
        float result = 0;
        for (int i = 0; i < n; ++i)
            result += a[i] * b[i];
        return result;
       #endif
    }

    /** taps · input from `first`, with the input zero outside [0, length). */
    float dotClipped (const float* taps, const float* input, std::int64_t length, std::int64_t first, int width)
    {
        if (first >= 0 && first + width <= length)
            return dot (taps, input + first, width);
        double sum = 0;
        for (int m = 0; m < width; ++m)
            if (const auto at = first + m; at >= 0 && at < length)
                sum += (double) taps[m] * input[at];
        return (float) sum;
    }

    /** Both rates as whole numbers of hertz, or nothing. */
    bool wholeRates (double fromRate, double toRate, std::int64_t& from, std::int64_t& to)
    {
        from = (std::int64_t) std::llround (fromRate);
        to = (std::int64_t) std::llround (toRate);
        return std::abs ((double) from - fromRate) < 1e-9 && std::abs ((double) to - toRate) < 1e-9 && from > 0 && to > 0;
    }
}

int tapsFor (double fromRate, double toRate)
{
    return 2 * design (fromRate, toRate).half;
}

juce::AudioBuffer<float> resample (const juce::AudioBuffer<float>& in, double fromRate, double toRate)
{
    if (fromRate == toRate || fromRate <= 0 || toRate <= 0)
        return in;

    const auto d = design (fromRate, toRate);
    const int width = 2 * d.half;
    const std::int64_t inLength = in.getNumSamples();
    const auto outLength = (std::int64_t) std::llround ((double) inLength * toRate / fromRate);
    juce::AudioBuffer<float> out (in.getNumChannels(), (int) outLength);

    std::int64_t from = 0, to = 0;
    if (wholeRates (fromRate, toRate, from, to))
    {
        const auto g = std::gcd (from, to);
        const std::int64_t p = from / g, q = to / g;   // output k reads input k·p/q
        if (q <= kMaxExactPhases)
        {
            std::vector<float> bank ((size_t) (q * width));
            for (std::int64_t ph = 0; ph < q; ++ph)
                phase (d, (double) ph / (double) q, bank.data() + ph * width);
            for (int ch = 0; ch < in.getNumChannels(); ++ch)
            {
                const float* x = in.getReadPointer (ch);
                float* y = out.getWritePointer (ch);
                for (std::int64_t k = 0; k < outLength; ++k)
                {
                    const std::int64_t at = k * p;
                    const std::int64_t j0 = at / q, ph = at % q;
                    y[k] = dotClipped (bank.data() + ph * width, x, inLength, j0 - d.half + 1, width);
                }
            }
            return out;
        }
    }

    // Any other ratio: the two nearest of kBlendPhases + 1 phases, blended.
    std::vector<float> bank ((size_t) ((kBlendPhases + 1) * width));
    for (int ph = 0; ph <= kBlendPhases; ++ph)
        phase (d, (double) ph / kBlendPhases, bank.data() + (size_t) ph * (size_t) width);
    const double step = fromRate / toRate;
    for (int ch = 0; ch < in.getNumChannels(); ++ch)
    {
        const float* x = in.getReadPointer (ch);
        float* y = out.getWritePointer (ch);
        for (std::int64_t k = 0; k < outLength; ++k)
        {
            const double at = (double) k * step;
            const auto j0 = (std::int64_t) std::floor (at);
            const double where = (at - (double) j0) * kBlendPhases;
            const int ph = std::min (kBlendPhases - 1, (int) where);
            const float w = (float) (where - ph);
            const auto first = j0 - d.half + 1;
            const float a = dotClipped (bank.data() + (size_t) ph * (size_t) width, x, inLength, first, width);
            const float b = dotClipped (bank.data() + (size_t) (ph + 1) * (size_t) width, x, inLength, first, width);
            y[k] = a + w * (b - a);
        }
    }
    return out;
}

} // namespace st::resampler
