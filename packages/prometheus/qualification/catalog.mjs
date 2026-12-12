#!/usr/bin/env node
import { workflows, faults } from './scenarios.mjs';
import { deliveryPlanScenarios } from './delivery-plan.scenarios.mjs';

console.log(JSON.stringify({ workflows, faults, deliveryPlans: deliveryPlanScenarios, note: 'Required observations, not qualification results. No service or model work occurred.' }, null, 2));
