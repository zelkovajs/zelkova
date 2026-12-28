# Send images to a model

A workflow can send images to a model together with the text. The model can then
describe a photo, sort pictures or read a scan. This guide shows how to send an image.
It also states the limits and the support of each adapter.

## Send an image

Give the images in the `images` field of `llm.generate`:

<<< ../../../packages/core/test/llm/support/model-images.ts#send-images

The model reads the images in their order, and then it reads the input. An image has
one of two forms:

| Form | What it holds |
| --- | --- |
| `{ url }` | An `https` URL. The model vendor reads the image from it |
| `{ mediaType, data }` | The content of the image as base64, without the prefix `data:` |

The media type is `image/jpeg`, `image/png`, `image/gif` or `image/webp`. If an image
is wrong, the model call fails with `invalid_input` before a request to the vendor.
The error gives the position of the image. It does not show the URL or the data.

## Choose the form

Use a URL only for an image that the vendor can read without a sign-in. The vendor can
refuse a URL, for example because the `robots.txt` of the site forbids the read.
A workflow that continues after a restart needs the same image again. So do not use a
URL that ends after a short time.

Use the base64 form for a private image. A step saves its result in the run. The
setting `runtime.maxStepResultBytes` limits that result, and base64 is about one third
larger than the image. So make a large image smaller before you return it from a step.

Each vendor has its own limits for the size and the number of the images. Each image
also counts as input tokens. Read the documentation of the vendor for the numbers.

## The support of a model

If the model does not support images, the call fails with `invalid_input`, reason
`images_not_supported`.

- The [Anthropic adapter](./anthropic.md) reads the support from the Models API.
- The [OpenAI-compatible adapter](./openai-compatible.md) reads it from its
  configuration field `images`.
- [An adapter of your own](./write-an-adapter.md#a-model-adapter) states it in
  `capabilities.images`.
