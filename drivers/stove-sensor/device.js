'use strict';

const { ZigBeeDevice } = require('homey-zigbeedriver');
const { CLUSTER } = require('zigbee-clusters');

const ENDPOINT_ID = 1;

/**
 * Smart Stove Sensor SZ20
 *
 * Clusters (endpoint 1):
 *  - Basic (0)
 *  - Power Configuration (1)        -> measure_battery
 *  - Identify (3)
 *  - Temperature Measurement (1026) -> measure_temperature
 *  - Occupancy Sensing (1030)       -> device-internal only, not exposed to Homey
 *  - IAS Zone (1280)                -> alarm_motion
 *  - Manufacturer specific (65281)
 *  - Output (client): OnOff (6), OTA (25)
 *
 * The 5.8 GHz radar reports presence on the Occupancy Sensing cluster, but
 * that state is used only on the device. Homey displays the IAS Zone alarm,
 * which the device raises when temperature exceeds its configured threshold
 * while the radar reports no presence (unattended cooking).
 *
 * The device is a sleepy end device: attribute reports arrive asynchronously
 * and read/configure operations may fail while the device is asleep.
 */
class StoveSensor extends ZigBeeDevice {

  async onNodeInit({ zclNode }) {
    this._iasZoneEnrolled = false;

    // ---------- measure_battery (Power Configuration, 0x0020) ----------
    this.registerCapability('measure_battery', CLUSTER.POWER_CONFIGURATION);

    // ---------- measure_temperature (Temperature Measurement, 0x0402) ----------
    // measuredValue = 100 x temperature in degrees Celsius, handled by
    // homey-zigbeedriver's default reportParser.
    this.registerCapability('measure_temperature', CLUSTER.TEMPERATURE_MEASUREMENT);

    try {
      const endpoint = zclNode.endpoints[ENDPOINT_ID];

      // ---------- alarm_motion (IAS Zone, 0x0500) ----------
      const iasZoneCluster = endpoint.clusters[CLUSTER.IAS_ZONE.NAME];
      if (iasZoneCluster) {
        iasZoneCluster.onZoneStatusChangeNotification =
          payload => this.onZoneStatusChangeNotification(payload);
        iasZoneCluster.onZoneEnrollRequest =
          payload => this.onZoneEnrollRequest(payload);
      } else {
        this.error('IAS Zone cluster not found on endpoint 1');
      }
    } catch (err) {
      this.error('Failed to register cluster listeners', err);
    }

    // Configure attribute reporting once, queued until the next wake-up.
    if (this.isFirstInit()) {
      this.configureReporting().catch(err => this.log('configureReporting failed:', err.message));
    }

    // Enroll the IAS zone so zoneStatusChangeNotification is sent to Homey.
    this.enrollIasZone().catch(err => this.log('enrollIasZone failed:', err.message));

    // Best effort initial values (silently ignored when the device is asleep).
    this.readInitialState().catch(() => {});

    this.log('Stove Sensor SZ20 has been initialized');
  }

  // ---------------------------------------------------------------------------
  // Cluster helpers
  // ---------------------------------------------------------------------------

  _getCluster(clusterName) {
    const endpoint = this.zclNode && this.zclNode.endpoints
      && this.zclNode.endpoints[ENDPOINT_ID];
    return endpoint && endpoint.clusters ? endpoint.clusters[clusterName] : undefined;
  }

  async configureReporting() {
    const powerConfiguration = this._getCluster(CLUSTER.POWER_CONFIGURATION.NAME);
    if (powerConfiguration) {
      await powerConfiguration.configureReporting({
        batteryPercentageRemaining: {
          minInterval: 3600,
          maxInterval: 43200,
          minChange: 2,
        },
      });
    }

    const temperatureMeasurement = this._getCluster(CLUSTER.TEMPERATURE_MEASUREMENT.NAME);
    if (temperatureMeasurement) {
      await temperatureMeasurement.configureReporting({
        measuredValue: {
          minInterval: 10,
          maxInterval: 600,
          minChange: 50, // 0.5 degrees Celsius
        },
      });
    }

    const iasZone = this._getCluster(CLUSTER.IAS_ZONE.NAME);
    if (iasZone) {
      await iasZone.configureReporting({
        zoneStatus: {
          minInterval: 0,
          maxInterval: 3600,
        },
      });
    }

    this.log('Attribute reporting configured');
  }

  async readInitialState() {
    const powerConfiguration = this._getCluster(CLUSTER.POWER_CONFIGURATION.NAME);
    if (powerConfiguration) {
      const { batteryPercentageRemaining } =
        await powerConfiguration.readAttributes(['batteryPercentageRemaining']);
      if (typeof batteryPercentageRemaining === 'number') {
        await this.setCapabilityValue('measure_battery', batteryPercentageRemaining / 2);
      }
    }

    const temperatureMeasurement = this._getCluster(CLUSTER.TEMPERATURE_MEASUREMENT.NAME);
    if (temperatureMeasurement) {
      const { measuredValue } = await temperatureMeasurement.readAttributes(['measuredValue']);
      if (typeof measuredValue === 'number') {
        await this.setCapabilityValue('measure_temperature',
          Math.round((measuredValue / 100) * 10) / 10);
      }
    }

    const iasZone = this._getCluster(CLUSTER.IAS_ZONE.NAME);
    if (iasZone) {
      const { zoneStatus } = await iasZone.readAttributes(['zoneStatus']);
      this.onZoneStatusChangeNotification({ zoneStatus });
    }
  }

  // ---------------------------------------------------------------------------
  // Report handlers
  // ---------------------------------------------------------------------------

  /**
   * IAS Zone is the sole source for alarm_motion. The device sets alarm1
   * when temperature exceeds its configured threshold while the radar
   * reports no presence. An empty bitmap means the alarm has cleared, so
   * alarm1 is mapped directly (including false).
   */
  onZoneStatusChangeNotification({ zoneStatus } = {}) {
    if (!zoneStatus) return;

    this.log('IAS Zone status change:', zoneStatus);
    this.setCapabilityValue('alarm_motion', Boolean(zoneStatus.alarm1)).catch(this.error);

    if (typeof zoneStatus.battery === 'boolean' && zoneStatus.battery) {
      this.log('Device reports low battery (IAS Zone battery bit)');
    }
  }

  // ---------------------------------------------------------------------------
  // IAS Zone enrollment
  // ---------------------------------------------------------------------------

  async enrollIasZone(attempt = 1) {
    const iasZone = this._getCluster(CLUSTER.IAS_ZONE.NAME);
    if (!iasZone) return;

    try {
      await iasZone.zoneEnrollResponse({ enrollResponseCode: 0, zoneId: 0 });
      this._iasZoneEnrolled = true;
      this.log('IAS Zone enrolled');
    } catch (err) {
      this._iasZoneEnrolled = false;
      this.log(`IAS Zone enroll attempt ${attempt} failed: ${err.message}`);
      if (attempt < 3) {
        setTimeout(() => {
          this.enrollIasZone(attempt + 1).catch(this.error);
        }, 5000 * attempt);
      }
    }
  }

  onZoneEnrollRequest({ zoneId } = {}) {
    this.log('IAS Zone enroll request received, zoneId:', zoneId);
    const iasZone = this._getCluster(CLUSTER.IAS_ZONE.NAME);
    if (!iasZone) return;

    iasZone.zoneEnrollResponse({ enrollResponseCode: 0, zoneId: zoneId || 0 })
      .then(() => {
        this._iasZoneEnrolled = true;
        this.log('IAS Zone enrolled after device request');
      })
      .catch(this.error);
  }

  /**
   * Sleepy end devices wake up on their own schedule; re-enroll whenever the
   * device announces itself again before enrollment succeeded.
   */
  async onEndDeviceAnnounce() {
    this.log('Device announced (awake)');
    if (!this._iasZoneEnrolled) {
      await this.enrollIasZone();
    }
  }

  // ---------------------------------------------------------------------------
  // Device lifecycle
  // ---------------------------------------------------------------------------

  async onAdded() {
    this.log('Stove Sensor SZ20 has been added');
  }

  async onSettings({ oldSettings, newSettings, changedKeys }) {
    this.log('Stove Sensor SZ20 settings where changed', changedKeys);
  }

  async onRenamed(name) {
    this.log('Stove Sensor SZ20 was renamed to', name);
  }

  async onDeleted() {
    this.log('Stove Sensor SZ20 has been deleted');
  }

}

module.exports = StoveSensor;
