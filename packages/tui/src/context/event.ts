import type { VaxonEvent } from "@vaxon/client"
import { useClient } from "./client"

type EventMetadata = {
  directory: string | undefined
}
type VaxonEventMap = { [Type in VaxonEvent["type"]]: Extract<VaxonEvent, { type: Type }> }

export function useEvent() {
  const client = useClient()

  function subscribe(handler: (event: VaxonEvent, metadata: EventMetadata) => void) {
    return client.event.listen(({ details }) => {
      if (details.type === "server.connected") return
      handler(details, { directory: details.location?.directory })
    })
  }

  function on<T extends VaxonEvent["type"]>(
    type: T,
    handler: (event: VaxonEventMap[T], metadata: EventMetadata) => void,
  ) {
    return client.event.on(type, (event) => {
      handler(event, { directory: event.location?.directory })
    })
  }

  return {
    subscribe,
    on,
  }
}
