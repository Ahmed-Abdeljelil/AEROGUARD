
async function getVLM(b, pc) {
  const tag = tagOf(pc);

  let timeoutId = null;

  try {
    // Convert the captured frame to Base64.
    const image = await blobB64(b);

    // Create request cancellation controller.
    const controller = new AbortController();

    // Allow up to 90 seconds for analysis.
    timeoutId = setTimeout(() => {
      controller.abort();
    }, 90000);

    let response;

    try {
      response = await fetch(API, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          image: image
        }),
        signal: controller.signal
      });
    } finally {
      clearTimeout(timeoutId);
      timeoutId = null;
    }

    // Handle rate limiting.
    if (response.status === 429) {
      const error = new Error('rate');
      error.code = 'rate_limited';
      throw error;
    }

    // Handle server errors.
    if (!response.ok) {
      const errorText = await response.text().catch(() => '');

      throw new Error(
        'HTTP ' +
        response.status +
        ' ' +
        errorText.slice(0, 300)
      );
    }

    // Parse the response.
    const data = await response.json();

    if (!data || !data.result) {
      throw new Error('Invalid VLM response');
    }

    // Record successful live analysis.
    srcLabel =
      'LIVE · real VLM call · ' +
      (data.model || 'Gemini');

    rec.push({
      tag: tag,
      model: data.model,
      time: new Date().toISOString(),
      result: data.result
    });

    $('bR').style.display = 'inline-block';

    return data.result;

  } catch (error) {

    if (error.code === 'rate_limited') {
      throw error;
    }

    // Try an explicitly labelled recorded result.
    const recorded = REC.frames.filter(
      frame => frame.tag === tag
    );

    if (recorded.length > 0) {
      const frame =
        recorded[Math.floor(Math.random() * recorded.length)];

      srcLabel =
        'RECORDED REPLAY · This is not a new analysis of the current frame.';

      return frame.result;
    }

    // Report the actual failure.
    const resultError = new Error(
      error.name === 'AbortError'
        ? 'The analysis request timed out or was cancelled after 90 seconds.'
        : String(error.message || error)
    );

    resultError.code = 'no_backend';
    resultError.detail = resultError.message;

    throw resultError;

  } finally {
    if (timeoutId !== null) {
      clearTimeout(timeoutId);
    }
  }
}
