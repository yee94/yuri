# Add a device

First check `fleet-list` for an authorized node. If the device has already joined, use its returned identity. An offline node keeps its identity.

For a new device, open Account & Devices on a signed-in device and press the plus button beside Devices. Scan the code or open or paste the single-use login link on the destination. Confirm the request there and approve the matching device on the signed-in side. Keep links and recovery credentials out of chat and logs.

For a headless machine, the local desktop offers Add via SSH under the same plus button. Use a trusted target with noninteractive authentication. The installer checks the joining identity and closes SSH after enrollment. The initial grant covers node updates only. Grant other services on the destination as needed.

Account & Devices marks eligible devices with Update available. Update all updates those devices in sequence. If the outcome is unknown, refresh the device list before retrying. Use Shared configuration for configuration sync and authorize secrets separately.

Verify availability with `fleet-list` and service access with the requested operation. For a project, continue with [project registration](projects.md).
